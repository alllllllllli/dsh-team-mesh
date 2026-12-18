# iroh-link PoC 证据（2026-11-28，pc-ky614 ↔ mcloud）

本文件记录本轮 PoC 的**可复现命令与原始输出**，以及对上游组件的核实结果。
任何 token / 私钥都不在本文件里；ticket 是公开地址信息，仅保留长度/前缀。

环境：Windows 11（本机 pc-ky614）+ Windows 10 19044（mcloud，`172.24.112.11`）。
mcloud DSH webserver 端口本轮为 `53329`（127.0.0.1），本机 DSH webserver `52844`。
两端 `DSH_INTERCONNECT_TOKEN` 相同（内容不记录）。

---

## 1. 选型核实（一手来源）

查过的东西：

| 候选 | 一手来源 | 版本/维护 | 许可 | 结论 |
| --- | --- | --- | --- | --- |
| **dumbpipe**（n0 官方） | https://github.com/n0-computer/dumbpipe | v0.40.2（2026-11-19 release；repo pushed 2026-11-26；834★） | MIT OR Apache-2.0（仓库双 LICENSE 文件） | ✅ **采用**：`listen-tcp` / `connect-tcp` 正是 TCP-over-iroh；Windows x64 预编译 2.6MB |
| iroh 主库 | https://github.com/n0-computer/iroh | pushed 2026-11-27；13.1k★ | Apache-2.0 | 只有 QUIC 库 + iroh-relay + iroh-dns；`iroh/src` 无 CLI/tunnel 组件（TRANSPORTS.md 讲的是地址发现用的链路 transport：Tor/BLE，不是 TCP 转发） |
| naicoi92/iroh-tunnel | https://github.com/naicoi92/iroh-tunnel | pushed 2026-11-27；5★ | Apache-2.0 | 备选；社区小项目，功能与 dumbpipe 重叠，不选 |
| crva/pinhole | https://github.com/crva/pinhole | pushed 2026-10-31；4★ | MIT | 备选；同上 |
| chethan62/iroh-tunnel | GitHub search `iroh tcp` | 0★ | - | 不选（无维护信号） |
| iamd3vil/iroh-proxy / datum-cloud/iroh-gateway / flextunnel | GitHub search `iroh tunnel` | 0–18★ | 各异 | 不选：要么是 Rust SDK、要么绑定自家网关/客户端，不是“一个可执行文件当 TCP 隧道” |
| dsh-remote-task | https://github.com/zddzhangdada/dsh-remote-task | 2026-11-24 | MIT | 看过：DSH 插件自带 iroh 传输，但它是**自家业务协议**（配对/远程任务），不是通用 TCP 承载；不能拿来给 dsh-interconnect 用 |

结论：**用 n0 官方 dumbpipe v0.40.2**（固定版本 + SHA-256 校验，见
`vendor/iroh/README.md`），不自研 TCP-over-iroh。

---

## 2. PoC 步骤与输出

### 2.1 回环自测（本机 13098 → 本机 DSH 52844）

```powershell
# listener（本机起一个“对端”）
$env:IROH_SECRET = '<32字节hex>'
dumbpipe.exe listen-tcp --host 127.0.0.1:52844
# stderr: dumbpipe connect-tcp endpointabkmh...（完整 ticket）

# connector
dumbpipe.exe connect-tcp --addr 127.0.0.1:13098 <完整 ticket>

# 探活
curl -s -o NUL -m 2 -w '%{http_code} %{time_starttransfer}' `
  -H 'Upgrade: websocket' -H 'Connection: Upgrade' -H 'Sec-WebSocket-Version: 13' `
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Authorization: Bearer <token>' `
  http://127.0.0.1:13098/interconnect/link
```

输出：`101 0.054`（首次即通；后续并发 4 条连接全部 101）。

### 2.2 id-only 短 ticket 对照（不采用的原因）

同一对端点，把 ticket 换成 `dumbpipe generate-ticket` 的 63 字符 id-only ticket：

```text
short-ticket #1 = 000 0.000000s 20.000174s
short-ticket #2 = 000 0.000000s 20.014980s
short-ticket #3 = 000 0.000000s 20.012962s
```

3 次全部 20s 超时。→ 结论：**必须用 listen 打印的完整 ticket**（247 字符）。

### 2.3 跨机（本机 → mcloud）

mcloud 侧部署（细节见 `docs/iroh-link.md` §4）：`dumbpipe.exe` + `iroh-host.ps1`
（SYSTEM 计划任务 `dsh-iroh-host`）。对端状态：

```json
{"port":53329,"ts":"2026-11-28T12:23:37.0478514+08:00",
 "ticket":"endpointabkmhmrnfpvhkf6hvc2flc6otvz3npcubds2qgtdkp72pcvidzsy2byaenh…",
 "pid":22172,"ok":true,"ticketFile":"C:\\Users\\Admin\\.dsh\\iroh-link\\ticket.txt"}
```

ticket.txt = 247 字符完整 ticket（`ticket len=247`）。

本机承载（插件代码 `tools/iroh_link.mjs run`，不是手工 dumbpipe）：

```powershell
node tools/iroh_link.mjs run --config poc-config.json
# [iroh-link] 承载服务启动（transport=iroh，fallback=ssh）
# [iroh-link] mcloud 承载启动：iroh 前端口 127.0.0.1:13086 -> 后端 127.0.0.1:60785 pid=49880
# [iroh-link] mcloud 承载健康（101，iroh）
```

**验收项 1：101 + token 通过（iroh 承载）**

```text
=== iroh (via front 13086) ===
101|0.060716
101|0.064600
101|0.068532
101|0.073106
101|0.066530
```

**验收项 2：停掉手工 ssh -L 后 `mcloud` 仍 up**

停止 ssh 隧道（原命令 `ssh -N -L 127.0.0.1:13086:127.0.0.1:53329 Administrator@172.24.112.11`，
pid 43020），13086 改由 LocalFront 持有、后端接 iroh：

```text
$ netstat -ano | findstr :13086
  TCP    127.0.0.1:13086        0.0.0.0:0              LISTENING       34920   # LocalFront（node）
  TCP    127.0.0.1:13086        127.0.0.1:60309        ESTABLISHED ...

$ interconnect_peers
server  http://127.0.0.1:13080  [down]
s5      http://127.0.0.1:13082  [down]
cloud   http://127.0.0.1:13085  [down]
mcloud  http://127.0.0.1:13086  [up]
```

**验收项 3：ping + list**

```text
interconnect_ping mcloud  -> reachable: mcloud
interconnect_list mcloud  -> session-ae2889f3-c730-4730-a8a8-15e8bd016bf4 C:\代码脚本 [idle]
```

**验收项 4：断线恢复（两种故障都真跑）**

a) 杀掉本机 iroh 进程（后端 dumbpipe）：

```text
before: probe=101 backend=11480
killed backend
recovered=True in 5640ms          # 前端口未动，后端换 11480 -> 49880
# 日志：[iroh-link] mcloud 承载启动：iroh 前端口 127.0.0.1:13086 -> 后端 127.0.0.1:60785 pid=49880
```

b) 对端 listener 重启（换新 ticket）：

```text
before: pid=17796 ticketHash=6F5306ECB8A4
（杀掉 mcloud dumbpipe，iroh-host 守护 10s 内重拉）
remote restart: sawBreak=True recovered=True in 17513ms
after:  pid=22260 ticketHash=5CB5F2E3DEAC len=247
```

期间 mcloud 仍为 `up`，恢复后 `interconnect_ping mcloud -> reachable`。

c) 自动回退 ssh（把对端 listener 完全停掉 83s，且停止对端守护）：

```text
[iroh-link] mcloud 主承载连续失败 5 次，切换 fallback=ssh
[iroh-link] mcloud 承载启动：ssh（fallback） 前端口 127.0.0.1:13086 -> 后端 127.0.0.1:64873 pid=57380
[iroh-link] mcloud 承载健康（101，ssh）
probe 13086 = 101
```

（随后恢复对端守护并重启本机 CLI，回到 iroh 主承载。）

**验收项 5：全程不重启本机 DSH；mcloud 未重装/重启 DSH** —— 仅新增/停止
dumbpipe、iroh-host 计划任务、本机 node CLI 进程。

### 2.4 延迟对照（同一端口探 101，curl time_starttransfer）

| 承载 | 样本（秒） | 备注 |
| --- | --- | --- |
| iroh（经 LocalFront） | 0.0607 / 0.0646 / 0.0685 / 0.0731 / 0.0665 | 每连接新建 QUIC 连接 |
| ssh -L（临时 13098） | 0.0473 / 0.0451 / 0.0484 / 0.0397 / 0.0446 | 直连隧道 |

首次就绪：iroh 承载从进程启动到首个 101 = **4.8s**（含 ssh 取 ticket + dumbpipe 启动）；
ssh -L 隧道监听就绪 = **0.86s**。稳态每连接 iroh 约慢 15–20ms，同一量级。

### 2.5 Host 校验实验（FRP 类承载前提）

```text
# GET /interconnect/link，带正确 token
Host=127.0.0.1:52844        -> 101
Host=evil.thirdparty.example -> 101
Host=frp-test.example.com    -> 101
Host=localhost               -> 101

# GET /（GUI/静态资源）
Host=127.0.0.1:52844        -> 401 bytes=68
Host=evil.thirdparty.example -> 401 bytes=68
```

源码依据见 `docs/iroh-link.md` §7（`dsh-host-webserver/src/index.ts:530-543,585-618`；
`dsh-interconnect/lib/index.js:1534-1546` 与 `linkUrl`）。

---

## 3. 测试

```text
node --test test/iroh_link.test.mjs            -> 19 pass / 0 fail
node --test test/iroh_link_integration.test.mjs -> 1 pass（真 dumbpipe 回环，约 14s）
node --test "test/*.test.mjs"                  -> 348 pass / 0 fail（原 328 + 20 条新增）
```

---

## 4. 本轮留下的进程 / 清理

| 位置 | 进程 | 停止方式 |
| --- | --- | --- |
| 本机 | `node tools/iroh_link.mjs run --config …\poc-config.json`（pid 见 `_vendor\iroh-poc\cli.pid`，当前 34920；子进程 dumbpipe 48028） | `Get-CimInstance Win32_Process -Filter "Name='node.exe'" \| ? { $_.CommandLine -match 'iroh_link.mjs' } \| % { Stop-Process -Id $_.ProcessId -Force }` |
| mcloud | 计划任务 `dsh-iroh-host`（SYSTEM）→ `powershell host-iroh.ps1` + `dumbpipe listen-tcp` | `Stop-ScheduledTask -TaskName 'dsh-iroh-host'`；彻底删：`Unregister-ScheduledTask -TaskName 'dsh-iroh-host' -Confirm:$false` |

回滚到原 SSH 承载（端口不变，dsh-interconnect 自动重连）：

```powershell
Start-Process ssh.exe -WindowStyle Hidden -ArgumentList @(
  '-i','C:\Users\ky614\.ssh\id_ed25519_lead','-o','BatchMode=yes',
  '-o','StrictHostKeyChecking=no','-o','UserKnownHostsFile=NUL',
  '-N','-L','127.0.0.1:13086:127.0.0.1:53329','Administrator@172.24.112.11')
```

---

## 5. 未实现 / 未核实（别当已验证）

1. `frp` 承载：**未实现**（接口占位 + 明确报错）。FRP 平台转发 WebSocket Upgrade 与
   Authorization 头的能力、平台登录/实名/价格未调研。
2. 对端 **DSH 进程重启导致 webserver 端口变化**的完整链路未实测（本轮不允许重启
   mcloud DSH）；已验证的是“端口发现逻辑（token 探 101）”和“listener 重启 + 新
   ticket 重取”。
3. ssh 回退的远端端口是静态的（`127.0.0.1:53329`），对端 DSH 重启换端口后回退会失效。
4. 未做长时间（>1h）稳定性观察；未测企业网/全局 VPN 下的打洞成功率。
