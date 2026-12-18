# 承载层 `iroh-link`（0.8.1）

给 **dsh-interconnect** 换承载：设备之间的「交流」不再必须依赖 SSH 隧道 / 局域网，
改用 **iroh**（n0-computer 的 `dumbpipe`，TCP-over-iroh，QUIC + TLS，打洞优先、
失败回退 relay）。dsh-interconnect 本身一行不改——它只要求
`http://127.0.0.1:<localPort>` 能完成 WebSocket 升级（HTTP 101）并带对 token。

> **源码归 mesh，启动归宿主**。panel 通过 `tools/sync-mesh-link.mjs` 从 mesh 单向同步；
> 两个插件不能同时持有同一前端口。默认由 panel 启动，独立服务可使用下方的库或 CLI。

---

## 1. 架构

```
DSH A（本机）                                            DSH B（对端）
┌──────────────────────────────┐                        ┌──────────────────────────────┐
│ dsh-interconnect             │                        │ dsh-interconnect             │
│  peers.mcloud =              │   WebSocket + Bearer   │  /interconnect/link          │
│  http://127.0.0.1:13086      │ ◄────────────────────► │  （DSH webserver 随机端口）  │
└──────────────┬───────────────┘                        └──────────────▲───────────────┘
               │ TCP                                                    │ TCP 127.0.0.1:<port>
┌──────────────▼───────────────┐                        ┌──────────────┴───────────────┐
│ LocalFront（Node，长期持有）  │                        │ iroh-host.ps1（对端守护）     │
│  bind 127.0.0.1:13086 永不释放│                        │  ① 用 token 探 101 发现 DSH   │
└──────────────┬───────────────┘                        │     webserver 真端口（每次启动 │
               │ 转发到动态后端端口                       │     都会变）                  │
┌──────────────▼───────────────┐   iroh (QUIC/TLS)      │  ② 重启 listener              │
│ dumbpipe connect-tcp         │ ◄────────────────────► │  ③ 把**完整 ticket** 写入      │
│  bind 127.0.0.1:<随机后端>    │   打洞优先 / relay 兜底  │     ticket.txt               │
└──────────────────────────────┘                        └──────────────────────────────┘
```

要点：

1. **前端口与后端端口分离**。`LocalFront` 长期持有 DSH 认的固定端口（如 13086），
   隧道进程 bind 一个随机后端端口，每次重启轮换。原因见第 6 节（Windows TIME_WAIT）。
2. **对端端口动态发现**。对端 DSH webserver 端口每次重启都变（实测 mcloud 53329），
   由对端 `iroh-host.ps1` 用 token 探 `/interconnect/link` 的 101 找出来。
3. **ticket 每次重启都重取**。完整 ticket 含直连地址 + relay URL，会随 listener
   重启变化；本机重启承载时通过 `ticketCommand`（如 ssh 读对端 ticket.txt）重取。
   数据面不走 SSH，SSH 只用于引导取 ticket。
4. **frp 时后端在远端**。对端 frpc 把 DSH webserver 暴露成公网 `host:port`，本机
   LocalFront 直接转发过去（`setTarget({ host, port, mode, caFile? })`），本机没有隧道进程。

---

## 2. 可插拔 transport 接口

`src/iroh-link/transports/` 下的最小接口（加一种隧道 = 一个类 + 注册一行）：

| 成员 | 说明 |
| --- | --- |
| `id` | `'iroh' \| 'ssh' \| 'frp'` |
| `localEndpoint` | 隧道实际监听地址（后端端口）；frp 没有本地后端，这里是公网 `host:port` |
| `frontTarget?` | 可选：后端在远端时（frp）前端口直接转发到的 `{ host, port, mode, caFile? }`；其它 transport 不提供，服务层回退到分配的后端端口 |
| `ticket` | 需要带外交换的握手信息；iroh 有，ssh/frp 没有 |
| `async start()` | 拉起隧道进程；失败抛错（frp 只做配置校验，本机不拉进程） |
| `stop()` | 停止（子进程退出时 emit `'exit'`，服务层据此重启；frp 无子进程，stop 自行 emit） |
| `status()` | `{ id, pid, state, localEndpoint, ticket, ticketSource, lastError }` |

| transport | 状态 | 说明 |
| --- | --- | --- |
| `iroh` | ✅ 实现并实测 | `dumbpipe listen-tcp` / `connect-tcp` |
| `ssh` | ✅ 实现（回退用） | `ssh -N -L 127.0.0.1:{port}:<host>:<remotePort>`，`{port}` 由服务层替换成后端端口 |
| `frp` | TCP / HTTP / HTTPS | 不拉本机进程。`start()` 只做配置及 HTTPS 证书文件可读性检查，不向公网发请求；可达性由探活决定。 |

服务层（`src/iroh-link/index.js`）与隧道无关，负责：周期探活（101）、退避重启、
主承载连续失败切 fallback、状态快照。健康判据分三档：

| 探活结果 | 判定 | 动作 |
| --- | --- | --- |
| HTTP 101 升级 | 承载 + token 都通 | `up` |
| HTTP 401/403 或其它非 502 普通响应 | 鉴权被拒或未完成升级 | `degraded`，**不重启**（重启没用） |
| 502 / 连接失败 / 超时 | `down` | 连续计数满 `failuresBeforeRestart` 后重启隧道 |

---

## 3. 配置

panel 宿主的 profile 示例（`~/.dsh/profiles/<profile>/cordis.patch.yml`，本次迁移不改运行配置）：

```yaml
- id: dsh-html-panel
  config:
    irohLink:
      enabled: true
      transport: iroh                 # iroh | ssh | frp
      fallbackTransport: ssh          # 主承载连续失败后切过去；留空表示不回退
      # binaryPath / identityFile / credFile 均有默认值，一般不用写
      peers:
        mcloud:
          localPort: 13086            # 必须与 interconnect.config.peers.mcloud 的端口一致
          transport: iroh
          fallbackTransport: ssh
          ticketCommand:              # argv 数组，不经过 shell；按顺序 command → file → 静态
            - C:\WINDOWS\System32\OpenSSH\ssh.exe
            - -i
            - C:\Users\ky614\.ssh\id_ed25519_lead
            - -o
            - BatchMode=yes
            - Administrator@172.24.112.11
            - type C:\Users\Admin\.dsh\iroh-link\ticket.txt
          sshCommand:                 # 回退用；必须含 {port} 占位符
            - C:\WINDOWS\System32\OpenSSH\ssh.exe
            - -i
            - C:\Users\ky614\.ssh\id_ed25519_lead
            - -o
            - BatchMode=yes
            - -N
            - -L
            - "127.0.0.1:{port}:127.0.0.1:53329"
            - Administrator@172.24.112.11
```

字段说明：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 显式 true 才起 |
| `transport` / `fallbackTransport` | `iroh` / 空 | 全局默认，peer 可覆盖 |
| `binaryPath` | `vendor/iroh/dumbpipe.exe` | mesh 默认位置；panel 适配器使用 `lib/iroh-link/vendor/iroh/` |
| `identityFile` | `~/.dsh/iroh-link/identity.hex` | 本机 iroh 长期身份（32 字节 hex，**要备份**） |
| `credFile` | `~/.dsh/.credentials.yaml` | 读 `DSH_INTERCONNECT_TOKEN` 用于探活 |
| `probeIntervalMs` | `15000` | 探活周期 |
| `failuresBeforeRestart` | `2` | 连续几次探活失败才重启隧道 |
| `maxRestartsBeforeFallback` | `5` | 主承载连续失败几次后切 fallback |
| `ticketCommand` / `ticketFile` / `ticket` | 空 | ticket 三种来源，按序取第一个可用的 |
| `sshCommand` | 空 | ssh transport 必填，必须含 `{port}` |
| peer.`frp.remoteHost` / `frp.remotePort` | 空 / 0 | frp transport 必填：对端 frpc 暴露的公网目标（如 SakuraFrp） |
| peer.`frp.mode` | `tcp` | `tcp` 原始流、`http` 或 `https` 反代 |
| peer.`frp.caFile` | 未指定 | HTTPS 可选，可信 CA 或自签证书的本地 PEM 路径 |

frp 的配置形态——**本机不跑 frpc**，对端把它自己的 DSH webserver 暴露成公网地址；
`localPort` 仍是本机 dsh-interconnect 认的端口，LocalFront 直接转发到公网目标：

```yaml
      peers:
        server:
          localPort: 13080                 # 与 interconnect.config.peers.server 的端口一致
          transport: frp
          frp:
            remoteHost: node.example.test   # 域名或 IPv4，不含协议、路径或端口
            remotePort: 443
            mode: https
            caFile: 'C:\certs\node.crt'       # 自签示例；公有 CA 可省略
```

选择模式看**公网入口协议**而非隧道名字。TCP 隧道开启自动 HTTPS 时也要用 `https`。
HTTP(S) 会重写普通请求和 Upgrade 的 Host；HTTPS 用目标域名做 SNI 和证书校验。
自签证书须从受信任渠道取得并核对，不能用私钥替代；读不到 PEM、证书不可信或名字不匹配都会失败。
不要通过未加密的公网 TCP/HTTP 发送 DSH 凭据。切换后端不重新绑定本地前端口。

### 3.1 在独立宿主中使用

```js
import { installIrohLink } from 'dsh-team-mesh/iroh-link';
import { readFrpTargets } from 'dsh-team-mesh/frp-targets';
import { readRoutePrefs } from 'dsh-team-mesh/route-prefs';

// config 为 irohLink 段本身；root 由宿主提供，退出时调用返回的 disposer。
export function startLinks(config, root, onService) {
  return installIrohLink({
    config, onService,
    readPrefs: async () => (await readRoutePrefs({ root })).prefs,
    readFrpTargets: async () => (await readFrpTargets({ root })).targets,
  });
}
```

mesh 不猜测状态目录：缺少 `root` 时读取返回降级原因、写入失败，不读写默认用户目录。
panel 适配器继续使用 `$DSH_HOME/dsh-html-panel`。`route-prefs.json` 仅调整路线顺序，不删除原主备候选。
`frp-targets.json` 仅存设备目标；配置和覆盖按字段合并，因此未填写的 `caFile` 会沿用配置。
`GET/POST api/butler/frp` 和请求鉴权保留在 panel。保存后由宿主异步调用 `applyFrpTargets(touched)`；
`apply: "async"` 表示已安排重连，并非已连通。清除覆盖后回到配置。状态通过 `status().peers[].frpTarget` 查看。

本机也可以不起 DSH、直接用 CLI（PoC/运维）：

```powershell
node tools/iroh_link.mjs run    --config <config.json>       # 前台常驻
node tools/iroh_link.mjs status --config <config.json>
node tools/iroh_link.mjs probe  --port 13086
```

---

## 4. 对端工具与安装

### FRP（可选）

DSH 重启后 webserver 端口可能变化。可固定回源端口，或在对端使用 `src/iroh-link/frpc-host.ps1`。
脚本支持 INI / TOML 模板；只将选中代理的本地目标改到回环端口，找不到节时会新建代理。
先在临时目录做离线渲染（示例端口，不代表本机正在监听）：

```powershell
powershell -NoProfile -ExecutionPolicy RemoteSigned -File .\src\iroh-link\frpc-host.ps1 -ConfigOnly -Once `
  -Root .\scratch-frpc -LocalPort 54100 -ServerAddr node.example.test -RemotePort 12345
```

`-ConfigOnly` 不会拉起 frpc，指定 `-LocalPort` 后不探测 DSH。检查生成的代理段和 `state.json`。
实际使用须自备 frpc 和正确的 `-Template`、`-Section`；模板与渲染的配置可能含服务凭据，应放在受限目录，不入库。
`run-frpc.cmd` 是可选包装，使用执行账户的用户目录；不要把 SYSTEM 的用户目录当成桌面用户目录。
没有验证与启动器同时运行，切勿为同一隧道重复启动。mesh 不会自动注册任务或安装 frpc。

### iroh（`iroh-host.ps1`）

Git 不包含 `vendor/iroh/dumbpipe.exe`。Windows x64 参照 panel 的 `lib/iroh-link/vendor/iroh/README.md`：
上游 n0-computer/dumbpipe v0.40.2，`dumbpipe-v0.40.2-windows-x86_64.zip`，解压后 exe 的 SHA-256 为
`7d6edef3f30c98499c36166748f7190a93ed74a2be4e01fe9daa889730d05c6f`。可用 `binaryPath` 显式指定，
真管道测试可用 `DSH_IROH_BIN` 指定已有二进制。FRP 不依赖它。

对端需要：`dumbpipe.exe` + `iroh-host.ps1` + 一个常驻方式。

```powershell
# 1) 目录（示例：mcloud 的 Admin 用户）
#    C:\Users\Admin\.dsh\iroh-link\{dumbpipe.exe, host-iroh.ps1}

# 2) 注册计划任务（SYSTEM 身份，无需交互登录；用 powershell 5.1 执行）
$root = 'C:\Users\Admin\.dsh\iroh-link'
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c "' + $root + '\run-host.cmd"')
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName 'dsh-iroh-host' -Action $action -Principal $principal -Trigger (New-ScheduledTaskTrigger -AtLogOn) -Force
Start-ScheduledTask -TaskName 'dsh-iroh-host'
```

`run-host.cmd`（插件里已带：`src/iroh-link/run-host.cmd`，拷到对端同目录；把 stdout/stderr 落盘便于排障）：

```bat
@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0iroh-host.ps1" -Root "%~dp0." -CredFile "C:\Users\Admin\.dsh\.credentials.yaml" >> "%~dp0task.out.log" 2>&1
```

（`-CredFile` 按对端实际 DSH 账户改；`iroh-host.ps1` 与 `run-host.cmd` 都拷到
`C:\Users\<对端账户>\.dsh\iroh-link\`。）

脚本每个 `-IntervalSec`（默认 10s）循环：发现 DSH 端口 → listener 不在/端口变了就重启 →
把 listener 的**完整 ticket** 写进 `ticket.txt`。同目录产物：

| 文件 | 用途 |
| --- | --- |
| `secret.hex` | iroh 长期身份（`IROH_SECRET`）。**备份它**，丢了 NodeId 就变、所有 ticket 失效 |
| `ticket.txt` | 当前 listener 的完整 ticket（本机通过 ssh `type` 读取） |
| `state.json` | `{port,pid,ticket,ts,ok}` 心跳 |
| `host.log` / `dumbpipe.err.log` | 日志 |

> 注意：`iroh-host.ps1` 必须保持 **纯 ASCII**。Windows PowerShell 5.1 把无 BOM 的
> `.ps1` 按 ANSI 读，中文注释在某些代码页下会把脚本解析坏（实测踩过）。

---

## 5. ticket：为什么必须“完整 ticket”

`dumbpipe` 有两种 ticket：

1. `dumbpipe generate-ticket` 生成的 **id-only 短 ticket**（63 字符）；
2. `listen-tcp` 启动时打印的 **完整 ticket**（247 字符，含直连地址 + relay URL）。

**实测 id-only 短 ticket 连不上**（本机→mcloud，20s 超时×3 次全部失败；它依赖地址
发现服务，现网不灵）。完整 ticket 实测 **54–73ms** 建链。所以：

- `iroh-host.ps1` 只把完整 ticket 写进 `ticket.txt`（拿不到就保留旧文件，绝不覆盖成短 ticket）；
- 本机每次重启 connector 都通过 `ticketCommand` 重取（对端 listener 重启 → ticket 变）。

---

## 6. 为什么需要 LocalFront（Windows TIME_WAIT 实测）

第一版实现让 `dumbpipe connect-tcp` 直接 bind `127.0.0.1:13086`。杀掉它再立刻重启时：

```text
ERROR dumbpipe: error binding tcp socket to IntoIter([127.0.0.1:13086]):
  通常每个套接字地址(协议/网络地址/端口)只允许使用一次。(os error 10048)
```

原因：旧 listener 上已建立的 DSH 连接进入 `TIME_WAIT`，Windows 上新的 bind 会被挡，
要等 TIME_WAIT 过期（几十秒~两分钟）。这期间链路只能靠 fallback。

解法：`LocalFront` 长期持有 13086（只 bind 一次，永不释放），隧道 bind 随机后端端口
（13091、64744… 轮换）。重启 = 换后端 + 切 target，前端口不动 → **实测后端被杀后
5.6s 恢复 101**（含 1s 退避 + ssh 取 ticket + dumbpipe 启动）。

---

## 7. Host 校验核实（FRP 类承载的可行性前提）

**先核对宿主版本和启用的插件。** 桌面宿主 `0.3.0-rc.3` 的 `desktop` 配置用
`--host 127.0.0.1 --port 0` 启动，端口由系统分配。隧道的 `local_port` 不能证明 DSH 在该端口监听。
依赖已安装也不等于启用，要检查当前配置的 `dsh.profile.bundles` 以及实际注册的升级路由。

使用该版本的 WebServer、Connection 和 authentication-token，配合 `dsh-interconnect 0.17.0`
做隔离回环测试（临时内存凭据，无真实隧道）：未加载互联插件时，WebSocket Upgrade 连接被关闭；
加载后，回环 Host 收到 401，测试域名 Host 收到 403，均在宿主层被拒，尚未调用互联插件的凭据解析。
两种情况下普通 GET 都返回 404，**不能用普通 GET 判断 WebSocket 路由是否存在**。
应先验证宿主和插件的鉴权兼容性，再测试入口；不要关闭宿主鉴权或扩大信任范围。

### 旧版记录（仅适用于当时的宿主和配置）

一手证据（本机 0.2.2-rc.5 / app.asar 反解 `@deepseek-ai/dsh-host-webserver`）：

- `[Service.init]` 的请求处理用 `new URL(req.url ?? '/', 'http://x')`——Host 头被
  完全忽略（base 固定 `http://x`），只按 pathname 路由：
  `.../app.asar/dsh/node_modules/@deepseek-ai/dsh-host-webserver/src/index.ts:530-543`；
- WebSocket upgrade 同样只按 `new URL(req.url, 'http://x').pathname` 查路由表：
  同文件 `585-618`，无 Host/Origin 判断；
- `dsh-interconnect` 入站只校验 `Authorization: Bearer <token>`（timingSafeEqual）：
  `...node_modules/dsh-interconnect/lib/index.js:1534-1546`；客户端把 `https://`
  origin 转 `wss://`：同文件 `linkUrl`。

实测（本机 DSH webserver 52844）：

| 请求 | Host | 结果 |
| --- | --- | --- |
| `GET /interconnect/link` + 正确 token | `evil.thirdparty.example` | **101** |
| `GET /interconnect/link` + 正确 token | `frp-test.example.com` | **101** |
| `GET /` | `evil.thirdparty.example` | 401（应用鉴权，与 Host 无关） |

HTTP(S) 反代必须转发 WebSocket Upgrade 和 Authorization；不能只用首页 200 判断互联成功。
`LocalFront` 对普通 HTTP 和 Upgrade 均重写 Host，TLS 或上游连接失败时返回 502。

---

## 8. 恢复语义与调参

| 事件 | 行为 | 实测 |
| --- | --- | --- |
| 本机隧道进程被杀 | LocalFront 暂停转发 → 退避重启 → 新后端端口 → 前端口恢复 | **5.6s** 恢复 101 |
| 对端 listener 重启 | 探活失败 → 重启本机隧道并**重取 ticket** | **17.5s** 恢复（含对端守护 10s 轮询） |
| 对端长时间不可达 | 连续 5 次重启失败 → 自动切 `fallbackTransport: ssh`，链路恢复 | **83s** 后 fallback 生效、101 恢复 |
| token 不对 | 探活拿到 401 → 只标 `degraded`，**不重启** | 单测覆盖 |
| 主承载起不来（如 frp 配置缺字段） | 直接切 fallback；没有 fallback 则 `unsupported` 并报错 | 单测覆盖 |

调参建议：探活 `15s`、`failuresBeforeRestart: 2`、`maxRestartsBeforeFallback: 5` 起步；
要更快切 fallback 就调小后两者。

---

## 9. 已知限制 / 未实现

1. **SakuraFrp 的实测边界**：2026-12-18 的 panel 交接记录中，真实 TCP 隧道开启自动 HTTPS，
   配合 `mode=https`、可信 `caFile` 和指定连接 IP，到达过临时 101 服务。该服务不是 DSH，
   不能证明真实 DSH 鉴权或跨机通信已成功。本次迁移仅测本地 FRP 回环、证书和配置渲染。
   真实 DSH 经真实隧道、SakuraFrp 的 HTTP(S) vhost、端口漂移后的自动恢复均未验证。
2. **ssh fallback 的远端端口是静态的**：回退命令里写死的 `127.0.0.1:53329` 在 mcloud
   DSH 重启后会失效；要动态就回 iroh（对端守护会重新发现），或自己写探端口的回退脚本。
3. **对端 DSH 重启导致端口变化** 的完整链路未实测（本轮不许重启 mcloud DSH）；
   已实测的是「对端 listener 重启 + ticket 重取」和「端口发现逻辑」（`iroh-host.ps1`
   每次循环都会重新探 101）。**这是未核实项，别当成已验证。**
4. **iroh 依赖 UDP 出网 / relay**：企业网、全局 TUN VPN、fake-ip DNS 可能干扰打洞；
   直连失败会走 relay（延迟升高）。mcloud 现网实测直连成功（不依赖 relay 也应可用）。
5. **首次就绪慢于 ssh**：iroh 首连要 ssh 取 ticket + dumbpipe 启动，实测 ~4.8s；
   ssh -L 隧道 ~0.86s。但稳态每连接 101 延迟 iroh ~60-73ms vs ssh -L ~40-48ms，
   同一量级，iroh 优势是不依赖 SSH 隧道进程和固定远端端口。
6. **身份备份**：本机 `~/.dsh/iroh-link/identity.hex` 与对端 `secret.hex` 丢了不会
   断现有链路，但 NodeId 变化后旧 ticket 和既有对端信任要重建。
7. **插件启动边界**：本仓导出承载库，mesh 插件不会自行起隧道；启用时检查实际宿主的 profile。

---

## 10. 回滚（一条命令切换回 SSH 隧道）

配置层面本轮**没有改** profile，所以回滚只有两类情况：

```powershell
# A. 停掉 iroh 承载（CLI 或插件停用后 LocalFront 自动释放 13086）
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'iroh_link.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# B. 恢复原来的手工 SSH 隧道（端口不变，dsh-interconnect 自动重连）
Start-Process ssh.exe -WindowStyle Hidden -ArgumentList @(
  '-i','C:\Users\ky614\.ssh\id_ed25519_lead','-o','BatchMode=yes',
  '-o','StrictHostKeyChecking=no','-o','UserKnownHostsFile=NUL',
  '-N','-L','127.0.0.1:13086:127.0.0.1:53329','Administrator@172.24.112.11')

# C. 对端清理（可选）
#    Stop-ScheduledTask -TaskName 'dsh-iroh-host'; Unregister-ScheduledTask -TaskName 'dsh-iroh-host' -Confirm:$false
```

如果以后在 profile 里启用了 `irohLink`，回滚 = 把 `enabled: true` 改回 `false` 并重启
DSH；或在服务运行中调 `IrohLinkService.switchTransport(peer, 'ssh')`。

---

## 11. 自检与测试

```powershell
node tools/frp_selfcheck.mjs --demo    # 不读取真实凭据，只访问回环；预期 up / degraded
npm run test:iroh                     # 含 FRP 与偏好；未找到 dumbpipe 时跳过真管道
npm test                              # 全量还需本机的 vendor/node_modules 宿主契约依赖
```

验证自己的隧道前，先确认回源端口确实属于启用 interconnect 的目标 DSH，且入口是自己的可信域名。
自检默认读取 DSH 凭据，可用 `--cred-file` 指定；不要把 token 粘进命令行、日志或工单。示例须替换占位值：

```powershell
node tools/frp_selfcheck.mjs --host node.example.test --port 443 --mode https --ca C:\certs\node.crt --json
```

如本机 DNS 解析为 fake-ip，先核实入口地址；`--connect-ip` 只指定连接地址，不改证书校验、Host 或 SNI。
缺凭据时只检查可达性，不会报 UP。退出码：0 正常，1 参数错误，2 降级，3 不可达。
401/403 先检查宿主鉴权和 Host/Origin 策略，再核对互联凭据；502 检查入口协议、CA、证书域名与回源；升级请求返回 404 时核实实例与路由。

历史 iroh PoC 见 `docs/evidence/iroh-link-poc-20261128.md`。
