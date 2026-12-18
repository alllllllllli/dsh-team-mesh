# dsh-team-mesh

## 大管家跨 Harness 预览版

使用 Node.js 24，运行 `node src/butler/cli.js demo --open` 即可试用网页和本地自检。Windows 用户也可以双击 `Start-Butler.cmd`。演示不会调用模型。

请参阅 [服务端、执行端与 DSH 配置](docs/butler.md) 和 [MCP 与命令行](docs/butler-client.md)。独立服务默认回环端口 17390，下方旧版插件的单机板、普通板服务与原有 DSH 直投方式仍可使用。

### 维护与验证

任务板、调度和回执沿用原接口。承载逻辑集中在 `src/iroh-link/`，网络路线与 FRP 覆盖分别在
`src/route-prefs.js`、`src/frp-targets.js`。普通 HTTPS 与 WebSocket 升级使用相同的目标、Host、SNI 和证书校验；
修改设置后只调度受影响设备的重连，保存完成不代表已经连通。宿主适配器与状态目录按各插件独立保留。

1. 运行 `npm run test:iroh`；若有兼容的 dumbpipe，可设置 `DSH_IROH_BIN` 指向可执行文件。真实管道另需可用的 iroh 网络。
2. 运行 `npm test`，宿主契约测试需要本地的 vendor 依赖。ASAR 读取器支持带对齐填充的包头。
3. 在同级 panel 仓库运行 `node tools/sync-mesh-link.mjs ../dsh-team-mesh --check`。
   确认变更后从 panel 执行同一命令的 `--write` 模式，再复查两端；不要把本地宿主依赖目录加入 Git。
4. 配置与验证边界见 [承载说明](docs/iroh-link.md)。不要将凭据、隧道配置或运行日志写入仓库。

## 概览

**跨 DSH 实例 / 跨设备**的任务协作插件（Windows 优先）。

一个 DSH 实例里已经有 Agent Teams（`spawn_teammate`、任务板、Team UI），那是**实例内**的。
这个插件补的是它没有的那一半：**不同 DSH 实例之间怎么派活、怎么交接、怎么验收** —— 而且验收这件事
不接受模型自报，只认代码算得出来的物证。

两种模式，共用同一套工具与同一条门禁：

| 模式 | 板在哪 | 适用 |
| --- | --- | --- |
| **单机**（默认） | 本机 `$DSH_HOME/team/team.db` | 同一台机器上的多个 DSH 实例 |
| **远端**（多设备） | 一台主机的板服务（HTTP），各设备连它 | 跨设备共用**同一块**板 |

> **为什么需要远端模式**：板是本地 SQLite 文件，每台设备各写各的。
> 实测过：设备A 建任务派给设备B，投递成功；设备B 报证据得到 `TASK_NOT_FOUND` ——
> 任务在A的板里，B查的是自己的板。而且门禁要去磁盘读文件算哈希，
> 对方机器上根本没有那个文件，跨机永远无法完成。
> 远端模式把板挪到一处、把物证改成内容寻址，两个问题一起解掉。

## 承载层（0.8.1）：设备间「交流」可以不依赖 SSH 隧道

跨机通信仍然由 `dsh-interconnect` 负责；0.8.0 起它的**承载**可以换。
0.8.1 的实现源是本仓，运行时由 **dsh-html-panel** 读取配置和启动承载，mesh 插件本身不会重复监听。
独立使用时也可从 `dsh-team-mesh/iroh-link` 导入 `installIrohLink`。下面是 panel 的配置示例：

```yaml
- id: dsh-html-panel
  config:
    irohLink:
      enabled: true                    # 默认关闭
      transport: iroh                  # iroh | ssh | frp
      fallbackTransport: ssh           # 主承载连续失败自动回退（需配 sshCommand）
      peers:
        mcloud: { localPort: 13086 }   # 端口与 interconnect peers 保持一致
```

- `iroh` 承载 = n0 官方 `dumbpipe`（TCP-over-iroh，QUIC/TLS，打洞优先、relay 兜底），
  默认从 `vendor/iroh/` 读取二进制（不随 Git，亦可指定 `binaryPath`）；对端用 `src/iroh-link/iroh-host.ps1` 自动发现 DSH 端口并
  发布 ticket。
- `frp`：对端 frpc 发布服务，本地支持原始 TCP、HTTP 和 HTTPS 反代，WebSocket 升级时也改写 Host。
  自签 HTTPS 使用 `peer.frp.caFile` 指向可信 PEM，不关闭证书或主机名校验。
  `node tools/frp_selfcheck.mjs --demo` 可本地自检；对端的 `frpc-host.ps1` 为可选工具。
  真实 SakuraFrp TCP + 自动 HTTPS 的历史测试只接到临时 101 服务，尚未验证真实 DSH 端到端。
- 设计、配置细节、对端安装、恢复语义、已知限制与回滚：见 [`docs/iroh-link.md`](docs/iroh-link.md)。
- PoC 实测（本机 ↔ mcloud，含 101/peers/ping/list/断线恢复）：见
  [`docs/evidence/iroh-link-poc-20261128.md`](docs/evidence/iroh-link-poc-20261128.md)。

## 两种模式怎么选

```yaml
# 单机（不写 boardEndpoint 就是单机，行为与 0.1.0 完全一致）
- id: dsh-team-mesh
  config:
    boardPath: 'C:\Users\you\.dsh\team\team.db'   # 可省，默认 $DSH_HOME/team/team.db

# 远端（多设备共用一块板）
- id: dsh-team-mesh
  config:
    boardEndpoint: 'http://127.0.0.1:13090'
    boardToken: '<共享密钥，或留空走 DSH_TEAM_BOARD_TOKEN 环境变量>'
    boardTimeoutMs: 10000
```

## 远端板不可达时的降级行为（0.6.1）

0.6.0 及以前：配了 `boardEndpoint` 但连不上（板服务没起 / 隧道断了 / token 不对 / 返回非 JSON），
装配期直接抛错 → **整个插件不加载**，一个 `mesh_*` 工具都没有。

> 真事故（2026-11-21）：重启后 `boardEndpoint: http://172.24.112.14:13090` 恰逢网络断，
> `registerAll` 的健康检查抛错，团队任务工具全部消失；只在
> `$DSH_HOME/team/mesh-load-error.json` 里留下一条证据，模型和用户都看不出"插件没加载"。

0.6.1 起默认**自动降级到单机板**，插件照常加载：

| 配置 | 远端连不上时的行为 |
| --- | --- |
| `boardFallback: 'local'`（**默认**，可省略） | 打一条 WARN 日志（含 endpoint 与错误摘要，**不含 token**）→ 改用本地板（`boardPath` 或 `$DSH_HOME/team/team.db`，与单机模式完全相同的实现）→ **全部工具照常注册** → 写 `mesh-degraded.json`，并删掉残留的 `mesh-load-error.json` |
| `boardFallback: 'fail'` | 维持 0.6.0 的旧行为：加载失败、写 `mesh-load-error.json`（`DSH_TEAM_STRICT=1` 时把异常抛给宿主） |

要点：

- 降级是**启动时一次性**决定。后台每 30s 用 2s 短超时探一次远端 `GET /health`
  （间隔可用 `boardRetryMs` 覆盖）；恢复只在日志/诊断里记一次 `remote_available_again: true`，
  并提示**重启 DSH 才切回远端** —— 插件**不做热切换**（本地板上已有降级期间的数据，中途换后端两边状态会打架）。
  后台定时器 `unref()` 且卸载时清掉，不会拖住进程。
- 降级时 `mesh_peers` 输出**首行**给出 `板模式：本地降级（原因：…）` 与「跨机任务不会同步」提示；
  `mesh_dispatch` 每次派发也会提示「当前本地板，跨机任务不会同步；网络恢复后重启 DSH 切回远端」。
  **降级期间跨机派活不可靠**：任务写在本地板里，连远端板的对端查不到它。
- 诊断文件与 load-error 同目录（远端/降级模式默认 `$DSH_HOME/team/mesh-degraded.json`），
  字段：`time` / `version` / `mode: 'local-degraded'` / `endpoint` / `error.message` / `hint`；
  探测到恢复后追加 `remote_available_again: true` 与 `remote_available_at`。**不含 boardToken**。
- 降级后本地板也起不来（库被锁 / 没权限 / 目录不可写）→ **仍按加载失败处理**
  （写 `mesh-load-error.json`，`DSH_TEAM_STRICT=1` 时抛错），不假装成功。
- `boardFallback` 只认 `local` / `fail` 两个值；写错（如 `locall`）按 `local` 处理并打一条 WARN
  —— 配置笔误不该把插件打挂，但也不能静默当对。

## 0.7.0：任务依赖 / 写域 / 乐观并发 / noWait 守卫

0.7.0 把 mesh 任务板**对齐官方 Agent Teams 的任务语义**（官方源码 `task-view.ts` / `task-graph.ts`，
MIT），并补了一个跨机派活特有的坑：子会话用长 `sleep` 把租约和发起方的等待一起拖长。
工具总数仍是 **14**（没有新增工具，只给既有工具加可选参数与文案）。schema 从 **4 升到 5**。

### 1) 任务依赖 `blockedBy`（`mesh_task_create`）

- `blockedBy: string[]`：任务 id 数组。**只有全部为 `done` 才 ready**；未 ready 时 `mesh_task_claim`
  拒绝并返回 `BLOCKED_BY_DEPS`；`mesh_task_adopt` 同样不能绕过依赖。
- 就绪判定照官方 `taskReady`：只认 `completed`（本插件 = `done`）。**`canceled` 不算完成** ——
  取消是终局，永远等不到 completed；引用了已取消任务的任务会一直阻塞（所以创建时就拒绝
  让已取消任务当 blocker）。
- 创建时校验：blocker 必须存在、不能重复、不能自依赖、不能成环（全图 DFS，与官方
  `assertTaskGraphCandidate` 同一套判据）。错误码：缺失 → `TASK_NOT_FOUND`、
  重复 → `INVALID_FIELD`、环/自依赖 → `TASK_DEPENDENCY_CYCLE`。
- `mesh_task_list` / `mesh_task_create` / `mesh_task_claim` 的返回带 `ready` 与 `blockedBy`；
  `ready` 是**派生值**（`open && 依赖全 done`），不落冗余状态列。

### 2) 写入范围 `writeScopes`（`mesh_task_create`）

- `writeScopes: string[]`：workspace 相对路径前缀（如 `src/parser`、`docs`）。归一化照官方
  `writeScope`：反斜杠转 `/`、去 `./` 与尾部 `/`；拒绝空串、绝对路径、盘符、含 `..` 的路径
  （错误码 `INVALID_WRITE_SCOPE`）。
- 与**进行中**任务（`working`/`claimed`）写域重叠时，任务视图返回
  `writeScopeWarnings`（`write scopes overlap with <task id>`，字段名与官方 `types.ts` 一致）。
  **只警告、不阻止**认领或写入 —— 写域是协作提示，不是锁。

### 3) 乐观并发 `expectedRevision`（claim / complete / cancel / report / adopt）

- 可选整数参数。与当前 `revision` 不一致 → `REVISION_CONFLICT`（**可重试**），
  返回 detail 里带 `expected_revision` / `current_revision` / `retryable: true`；
  任务**不会被改动**，绝不"读旧写新"式静默覆盖。
- `revision` 与老字段 `version` 同值（都来自 `task.version`），任务快照两个名字都给，
  方便老脚本与官方语义（`expectedRevision`）两边都能用。
- **注意**：本插件的 revision 是"写版本号"——**心跳/续租/派发回执也会 +1**。
  所以 `expectedRevision` 适合"读一次、马上写"的短窗口；跨心跳的长流程请省略它
  （省略 = 维持 0.6.1 的既有检查，不做 CAS）。
- 本插件**没有** `mesh_task_update` 工具（官方有 `team_task_update` 的 set_dependencies 等动作）；
  0.7 的依赖在创建时定死，没有"后改依赖"的入口（见下方已知限制）。

### 4) 错误码分类：哪些可重试，哪些是终局

机器可读分类在 `src/domain.js` 的 `ERROR_CATALOG`（`describeErrorCode()` / `isRetryableError()`），
HTTP 错误体也会带 `retryable` 与 `hint`。命名**不改老码**，只加别名：

| 类别 | 错误码（别名） | 可重试？ |
| --- | --- | --- |
| 任务不存在 | `TASK_NOT_FOUND` | ❌ 终局 |
| 任务已终结 | `TASK_CLOSED`（`TASK_TERMINAL`） | ❌ 终局 |
| 参数非法 | `INVALID_FIELD` / `INVALID_INPUT` / `INVALID_OUTCOME` / `INVALID_TRANSITION` / `INVALID_WRITE_SCOPE` | ❌ 终局 |
| 依赖成环 | `TASK_DEPENDENCY_CYCLE`（`TEAM_TASK_DEPENDENCY_CYCLE`） | ❌ 终局 |
| 被依赖阻塞 | `BLOCKED_BY_DEPS` | ❌ 终局**直到依赖变化**（依赖完成后可再 claim） |
| 状态不就绪 | `TASK_NOT_READY` | ❌ 终局（状态变化前重试无意义） |
| 版本冲突 | `REVISION_CONFLICT`（`TEAM_TASK_STALE_REVISION`）、`CONFLICT` | ✅ **可重试**：重读拿最新 revision |
| 租约被占 | `ALREADY_CLAIMED`（`LEASE_HELD`） | ✅ 可重试（前提：等租约过期/stale；在租期内重试无意义） |
| 门禁拒绝 | `GATE_REJECTED` | ❌ 终局（先补可采信证据） |
| 网络/限流 | `BOARD_UNREACHABLE` / `TIMEOUT` / `RATE_LIMITED` | ✅ 可重试 |

### 5) noWait 禁等待守卫（默认只作用于 mesh worker）

- 新建 `src/noWait.js`，用宿主真实 API `ctx.tools.guard()`（`app.asar` 的 dsh-tools 已确认存在；
  guard 在 pre-execute policy 之后对每次工具调用执行，返回字符串即拒绝）。
- 拦截三类：
  1. `bash` / `pwsh` 命令里出现 `sleep`（含 `Start-Sleep`）；
  2. **前台**命令 `timeoutMs > 30000`（`run_in_background: true` 不管）；
  3. `job_output` 的有效等待 > 5000ms（`wait: true` 且 `timeout_ms` 未传时按宿主默认 30s 算，也会被拦）。
- 拒绝原因写给模型看：为什么拦 + 怎么改（后台任务 + `job_output timeout_ms ≤ 5000` + heartbeat）。
- **默认只作用于"正在持有 mesh 任务的会话"**（本进程内登记表：claim/adopt 成功记入，
  complete/cancel 移除），主人自己的长命令不受影响。配置：

```yaml
- id: dsh-team-mesh
  config:
    noWaitGuard: 'mesh-workers'   # 默认；只拦持有 mesh 任务的会话
    # noWaitGuard: 'all'          # 全局拦（慎用）
    # noWaitGuard: 'off'          # 完全关闭
    # applyTo: 'mesh-workers'     # 同义别名（与 noWaitGuard 二选一即可）
```

- 宿主没有 `ctx.tools.guard()`（老版本宿主）→ **不装守卫、只 WARN**，绝不让插件装载失败。
- 已知边界：登记表在进程内，别的实例认领/收养不会回收到本进程；插件重启后为空
  （等价于"暂时不拦"，是安全方向）。

### 6) 与 0.6.1 板服务的协议兼容（硬要求）

生产共享板在 mcloud，跑的是 **0.6.1 服务端（schema 4）**，本次**不升级它**。
0.7 客户端启动时用既有 `/health` 做能力探测：

- 优先读 `/health.capabilities`（0.7+ 板服务新增的数组）；
- 没有就看 `schema_version >= 5`；
- 都没有 → **legacy 0.6.1**。

legacy 下自动降级，且**绝不因为新字段导致加载失败**：

| 能力 | legacy 服务端上的行为 |
| --- | --- |
| `blockedBy` / `writeScopes` | **不发送**；返回按空数组处理，`ready` 退化为 `open && 无依赖`（对老板而言是真值） |
| `expectedRevision` | **不发送**；退回 0.6.1 的既有检查（不做 CAS） |
| 派生字段 | 服务端没有 `ready/writeScopeWarnings` 时客户端补安全默认值，不编造结论 |
| 提示 | `mesh_task_create` / `mesh_task_list` 输出里明确写「远端板是 0.6.1 旧服务端，这些字段未生效」 |

本地板与 0.7+ 板服务（`capabilities` 或 schema ≥5）→ 三项全开。
升级板服务只需重启板服务进程，不需要改客户端（探测自动生效）；**客户端插件重启后才用新代码**。

### 7) schema v4 → v5 迁移（幂等）

- `task` 表新增 `blocked_by TEXT NOT NULL DEFAULT '[]'` 与 `write_scopes TEXT NOT NULL DEFAULT '[]'`。
  每次都按 `PRAGMA table_info` 判缺再 `ALTER TABLE`，可反复执行（幂等）；老行自动得到 `'[]'`，
  语义与 v4 一致（无依赖、无写域）。
- 没有建关联表：依赖/写域判定都需要"全量任务视图"，一条 `SELECT *` 比两套 JOIN + 迁移更简单。
- 用真实数据副本验证过：从**生产共享板（0.6.1, schema 4）只读拉取 30 条真实任务 / 177 条事件 /
  27 条证据**，物化成 v4 快照后跑迁移 —— 行数逐表一致、schema 4→5、老行依赖/写域为 `[]`、
  二次打开幂等。本机 `$DSH_HOME/team/team.db` 实测为 0 行（生产 DSH 连远端板，本地库只在降级时写），
  也照样验证了迁移机制与幂等。

### 8) 终态报告五态 + 人类注意力规则（文案对齐官方）

工具 description 与本节使用官方 Agent Teams 的同一套口径（官方 `prompts/work.md`、
`prompts/team/communication.md`，MIT）：

- **progress**：还在做、内部进展 —— 继续干活 + `mesh_task_heartbeat`；不 complete、不发消息。
- **ready**：自检通过 + 证据齐 —— 先 `mesh_task_report(pass + evidenceRef)`，再 `mesh_task_complete`。
- **blocked**：被**必须由人**解决的事挡住 —— report 里写清缺什么、人现在能做什么。
- **failed**：试过且确定做不了 —— `report(fail, note=原因)` + `mesh_task_cancel(reason)`。
- **dropped**：查无此事 / 无需动作 —— `cancel(reason="dropped: …")`，不发消息。

**人类注意力规则（默认沉默）**：只有「人能行动 / 结果可用 / 确定做不了」才值得打扰人；
内部进展、未完成草稿、待跑的检查都不发。发之前做"删句测试"：删掉这句，人还能理解结果或行动吗？

### 9) 与 DSH 官方 Agent Teams 的分工（别用错层）

| 场景 | 用什么 |
| --- | --- |
| 单机、同一进程树内的多代理协作（spawn teammate / 任务板 / Web 面板 / 依赖 / 写域 / CAS） | **官方 Agent Teams**（DSH 0.2.2 起内置） |
| 跨进程 / 跨机器共享任务板 | mesh（本插件） |
| 租约 + 心跳 + 三证据接管（判定"负责人是不是真死了"） | mesh |
| 证据门禁（物证哈希由代码实算，不接受模型自报） | mesh |
| 回执窗口 / ack_timeout / 入站唤醒限速 | mesh |

mesh 的 0.7 任务语义是**向官方对齐**（字段名 `blockedBy` / `writeScopes` / `expectedRevision` /
`ready` / `writeScopeWarnings` 与官方 `types.ts` 一致），单机场景没有必要拆成两个板。

### 0.7 的已知限制（不隐瞒）

1. 依赖只能在**创建时**设定；没有 `set_dependencies` / 后改依赖的工具（工具总数保持 14）。
2. 依赖被 `cancel` 后，依赖方仍被阻塞（只认 `done`）；取消时返回会列出受影响的依赖方。
3. `revision` 包含心跳/派发回执等写操作，`expectedRevision` 跨心跳会冲突（可重试，重读即可）。
4. 远端 legacy（0.6.1）板上三项新能力**不可用**（有意为之：比"发了新字段把老服务端打挂"安全）。
5. `noWaitGuard` 的 worker 登记表在进程内；跨实例/重启不回收（只影响是否启用守卫，不影响任务语义）。
6. 本次**未在真实 DSH 宿主里加载 0.7.0**（未重启 DSH），宿主内行为需重启后确认。

## 为什么可行（单机的关键前提）

同一台机器上所有 DSH 实例共享 `DSH_HOME`。于是：

- **共享任务板** = 一份 SQLite 文件 `$DSH_HOME/team/team.db`，谁写谁读都看见（WAL + `busy_timeout`）。
- **通知** = 复用已有的 `dsh-interconnect` 服务（`ctx.interconnect`），把任务卡推到对端某个会话。

不需要另造协议、不需要端口、不需要账号：这两样机器上都已经有了。

## 工具（全部 `mesh_` 前缀）

| 工具 | 作用 |
| --- | --- |
| `mesh_peers` | 列对端实例与链路状态；0.6 起每行带 **TCP 连通性 / 链路状态 / down 时并列候选原因**；`includeSessions` 再列对端活会话 |
| `mesh_peer_probe` | **单点诊断**一个对端：origin / 解析后 host:port / TCP 耗时与错误 / 链路状态 / 最后错误 / ≤3 条可执行建议（0.6 新增） |
| `mesh_task_create` | 在共享板上建任务（`requestId` 幂等） |
| `mesh_task_list` | 列任务（按状态 / 负责人过滤）；显式标出 `STALE` / `ACK_TIMEOUT` |
| `mesh_task_claim` | 认领 + **拿租约**（默认 10 分钟）；租约内不可被抢，stale 后可接管 |
| `mesh_task_adopt` | **三证据收养**：租约失效后用时间 + 身份 + 事件三类证据接管（比 claim 更安全，见下文） |
| `mesh_task_ack` | **收到任务卡后回执**，告诉派发方"有人接了" |
| `mesh_task_heartbeat` | 续租，表示"我还在干"（建议 ≤5 分钟一次） |
| `mesh_task_report` | 记录证据：`executed` / `outcome` / `note` / `evidenceRef` |
| `mesh_task_complete` | 请求完成（门禁在写事务内重判） |
| `mesh_task_cancel` | 取消（终态） |
| `mesh_dispatch` | 把自包含任务卡推到对端实例的某个会话，并**开启回执窗口** |
| `mesh_inbox` | 查看未读动态（按游标增量，不重复刷屏）；正常情况下会自动注入 |
| `mesh_events` | 看审计事件流 |

共 **14** 个工具，注册名以 `src/spec.js` 的 `TOOL_NAMES` 为准（`toolNames()` 与 `allSpecs()` 逐条对齐，
契约测试锁住条数）。

> **为什么用 `mesh_` 而不是 `team_`**：DSH 自带的 Agent Teams 已经占了 `team_task_create` /
> `team_task_list` 这些名字。同名注册会互相遮蔽，所以刻意避让。

## 对端诊断（0.6）：`mesh_peers` 能说清"为什么 down"

0.5 之前 `mesh_peers` 只给 `up` / `down`，排查"SSH 隧道指错端口"时看不出是端口不通、
隧道断了、token 不对还是 instanceId 不匹配 —— 真实排查花了半小时。0.6 起每行补三种证据：

| 字段 | 来源 | 说明 |
| --- | --- | --- |
| **TCP 连通性** | 本插件用 `node:net` 真连一次配置 origin 的 host:port，1s 超时 | `通（12ms）` / `不通（ECONNREFUSED…，耗时 3ms）` / `跳过（origin 是 self 解析函数）` |
| **链路状态** | `ctx.interconnect.peers()` 的 `link` | `up` / `down`（interconnect 自己的判定） |
| **可能原因** | 按「TCP × link」组合并列列出 | down 时列：端口不通 / 隧道断了 / token 不一致 / instanceId 不匹配 —— **区分不了就并列，不挑一个写成结论** |

单个对端要看细节用 `mesh_peer_probe({ instanceId })`，返回配置 origin、解析后的 host/port、
TCP 可达性与耗时、链路状态、最后错误（interconnect 的 `peers()` 不暴露错误字段，这里给的是本轮
TCP 探测的具体错误；没有就如实说"无"）、≤3 条可执行建议（例如 `Test-NetConnection` 该连哪个 host:port）。
`instanceId` 必须是已配置的键，否则报稳定码 `PEER_NOT_CONFIGURED`（即 interconnect 的
`peer-not-configured`）——这是**配置问题**，重试本工具没有意义，应先改 interconnect 的 `peers`。

> 只读边界：探测只是 TCP 连接后立即销毁 socket，不改 interconnect 源码/配置，不写任何状态；
> 对端链路 up 时也会连一下（多一次无害的 TCP 握手），不会触发 WS 鉴权或唤醒会话。

## 四件事必须分开：投递 / 知情 / 干活 / 完成

这是 v2 补的核心。v1 只做了前两件的"投递"，结果踩到真实的坑：
**对端把活做完了，但它不会主动发消息，于是发起方一直不知道。**

| 状态 | 怎么产生 | 谁看得见 |
| --- | --- | --- |
| **信没送到** | `mesh_dispatch` 返回 `delivered:false` | 投递方立刻看到原因 |
| **送到了没人管** | 投递成功但 `ackTimeoutMs`（默认 60s）内无 `mesh_task_ack` | 扫出 `ack_state=timeout` + `task.ack_timeout` 事件 |
| **有人接了但在干** | 收到 `mesh_task_ack` 并 `mesh_task_claim` | `ack_state=acked`，租约有效 |
| **人挂了/跑偏** | 租约到期无 `mesh_task_heartbeat` | 标 `stale` + `lease.stale` 事件，**可被接管** |
| **真的做完了** | 有可采信证据 + 门禁通过 | `lifecycle=done`，**下一轮自动注入**给发起方；0.5 起 `notifyOnComplete` 还会主动推一条短消息（见下文） |

**这五种状态在 `mesh_task_list` 里用不同标记显示，不会被抹平成"正常"。**

### 收件箱：发起方怎么"自动知情"

不用模型主动查。插件挂在宿主的 `agent/pre-step` 上（内置"模型切换提示"用的同一个扩展点），
在会话每一步之前：

1. 先扫一遍过期的 ack / 租约（保证注入的是**现在**的真相）
2. 取本会话游标之后的新事件
3. 若是新增，追加一条摘要消息进本步上下文
4. 游标前移到最后一条**已读**的 seq

游标存在板上（`cursor` 表，主键 `instance_id + session_id`），所以：

- 进程重启不丢，也不会重复刷屏
- 多会话互不干扰
- **注入失败游标不动**，下一轮能补上（宁可重复一次，也不永久丢）

`config.inbox === false` 可关闭自动注入（排障用）。

### 噪声过滤：`inboxExcludeKinds`

多台机器同时开着时，`peer.event`（别处会话的 created / disposed / running 状态）会
**占满注入窗口**，把真正关心的 `task.*` / `evidence.*` / `gate_rejected` 挤到 20 条之后——
实测过：真实任务事件要过两轮才浮上来。

```yaml
- id: dsh-team-mesh
  config:
    inboxExcludeKinds: ['peer.event']   # 默认值；传 [] 表示不过滤
    inboxLimit: 20
```

实现上有两个**必须同时成立**的点，缺一个就会退化成"饿死"：

1. **取更多、过滤后再截断**：单轮取 `limit × 5`，需要时继续向后翻页，
   保证噪声再多也能捞到真事件。
2. **被过滤的事件也算"看过"，游标必须越过它们**：否则噪声永久堵在队头，
   后面的事件永远读不到。

游标前移规则（这是正确性核心）：

| 情况 | 游标前移到 |
| --- | --- |
| 过滤后剩余 ≤ `limit` | 本轮**全部取出**的最后一条（噪声一并越过） |
| 过滤后剩余 > `limit` | 本轮**实际显示**的最后一条（未显示的真实事件绝不越过） |
| 过滤后一条不剩 | 本轮取出的最后一条（不注入内容，但游标必须前进） |

摘要里会写明 `（另有 N 条 peer 噪声已过滤；要看用 mesh_events）`，
所以"没动静"和"有噪声被滤掉"不会混为一谈。



## 派发之后（0.5）：stale 自动重派 / 完成通知

0.4 的"派发方跟踪止于 ack"到 0.5 补了两件**派发方一侧**的事，默认值按"不改变现有行为"来定：

| 功能 | 开关 | 默认 | 作用 |
| --- | --- | --- | --- |
| stale 自动重派 | `autoRedispatch` | **`false`（关）** | 本实例派出去、租约过期被标 `stale` 的任务，自动**再投一次**到原 `instanceId` / `sessionId` |
| 完成主动通知 | `notifyOnComplete` | **`true`（开）** | 本实例派出去的任务变成 `done` / `canceled` 时，给**原派发方会话**推一条 ≤200 字短消息 |

两件事共用一份**进程内登记表**（只有 `mesh_dispatch` **真的投递成功**才登记）和一个轮询定时器
（`redispatchPollMs`，默认 15s）。没派过活的插件实例上它等于零成本：登记表为空，一轮扫描直接返回。

```yaml
- id: dsh-team-mesh
  config:
    autoRedispatch: false     # 默认关；打开后 stale 任务会被自动补投
    maxRedispatch: 1          # 最多补投几次（按板上 task.redispatched 事件计）
    redispatchPollMs: 15000   # 上述两件事共用的轮询间隔
    notifyOnComplete: true    # 默认开；关掉就退回 0.4 的"只能自己刷板"
```

### stale 自动重派（`autoRedispatch`）

**四条同时满足才重派**（缺一条都不动）：

1. 任务**未终结**（`done` / `canceled` 不碰）；
2. 任务**已 stale**（租约过期被扫描标记，`task.stale=1`）；
3. 该任务的**重派次数 < `maxRedispatch`**（次数 = 板上 `task.redispatched` 事件条数，**不新增数据库字段**）；
4. 这次派发是**本实例发出的**（进程内登记表里有它，说明本进程真的投递成功过）。

重派 = 把同一张任务卡**再投给原 target**（`instanceId` + `sessionId`，不偷偷改投别的会话），
并 `recordDispatch` 开一个新的 **ack 窗口** —— 与一次普通派发完全同义。

- 成功落 `task.redispatched`：`reason`（`lease-stale`）、`attempt`、`original_instance`、
  `original_session`、`delivered`、`ack_state`；
- 失败落 `task.redispatch_failed`：含 `reason`（`session-not-live` / `unreachable` /
  `no-interconnect` …），**不写成功事件、不假装重派过**；同一条任务在本进程内失败一次后不再重试
  （避免每轮写一条失败事件），人工可 `mesh_task_adopt` / `claim` 接手；
- 关着（默认）时行为与 0.4 完全一致：不读、不写、不发。

### 完成通知（`notifyOnComplete`）

本实例派出去的任务在板上变成 `done` **或** `canceled` 时，给**原派发方会话**发一条短消息
（任务号 / 标题 / 最终状态 / 耗时 / 证据数量，≤200 字，不发整段 payload）：

```text
[mesh] t-1a2b3c4d 写报告 已完成
耗时 2m5s｜证据 1 条｜目标 server
```

**0.6 起投递顺序（每步都如实落 `channel`）**：

1. **本实例直投**：落点在本实例（`dispatcherInstance === 本实例 id`）时，直接用宿主
   `sessionController.prompt(request, signal)` 把短消息投给原派发方会话，**不依赖 interconnect
   的 `self` 路由**（0.5 的真实边界：本机 profile 没配 self，`send` 到自己的会话会
   `delivered:false`）。成功落 `task.notify_sent`（`channel=local-session`）。
2. **降级 interconnect**：本实例没有会话能力（没注入 `sessionController`）、或会话不活跃
   （`prompt` 抛错，如 `session/not-found`）时，退回 0.5 的 `ctx.interconnect.send`。
   成功落 `task.notify_sent`（`channel=interconnect`）。
3. **都不成**：本实例直投**真的试过**且 interconnect 也没送到 → 落 `task.notify_skipped`
   （`channel=none`，`reason` 写成 `all-channels-failed: local-session=…; interconnect=…`）；
   本实例通道本来就不适用（远端落点 / 没会话能力）而 interconnect 没送到 → 仍按 0.5 语义落
   `task.notify_failed`（`channel=interconnect`，含 `reason`）。**任何情况都不写成成功。**

- **同一任务只通知一次**（去重看板上 `task.notify_sent` / `task.notify_failed` /
  `task.notify_skipped` 事件，不新增字段）。
- **已知边界**：`sessionController.prompt` 只对**本机活着的会话**有效，会话已销毁/不属于本机时
  会失败并降级 —— 这条直投路径依赖宿主 `prompt(request, signal)` 的签名（与 `dispatcher.js`
  建子会话同一套），**没有在真实 DSH 宿主里跑过本轮**，单测用假 sessionController 锁形。

## 入站唤醒限速（0.6）：四道闸，默认全关

`maxRedispatch` 限的是**派发方**的补投次数，从来没限过**接收方被反复唤醒**。调研报告记录过
peng456 的实测事故：2.5 小时 / 54 个会话 / 800 万 token —— 就是这类循环的代价。
0.6 在 `mesh_dispatch` **入口、任何投递动作之前**过四道闸；命中任一就**不投递**（不建远端会话、
不发任务卡、不开 ack 窗口），返回稳定码并落审计 `dispatch.suppressed`。

```yaml
- id: dsh-team-mesh
  config:
    wakeGuard: false             # 总开关；关着 = 与 0.5 完全一致
    wakeNoWake: false            # true = 静默只落板（WAKE_SILENT）
    wakeMinTaskChars: 0          # >0 才检查：任务正文（title+brief+acceptance）少于 N 字不唤醒
    wakeThreadCooldownMs: 0      # >0 才检查：同一目标（instance+session）冷却期内不再唤醒
    wakeMaxPerThread: 0          # >0 才检查：同一目标累计唤醒次数上限
```

| 闸门 | 命中码 | 判定 | 说明 |
| --- | --- | --- | --- |
| ① 静默 | `WAKE_SILENT` | `wakeNoWake=true` | 显式"别唤醒任何接收方"，连建会话/投递都不做 |
| ② 太短 | `WAKE_TOO_SHORT` | `wakeMinTaskChars > 0` 且 正文 < 它 | 只数**任务正文**（title+brief+acceptance），不数任务卡模板 —— 否则空壳任务永远过闸 |
| ③ 冷却 | `WAKE_COOLDOWN` | `wakeThreadCooldownMs > 0` 且距上次唤醒不足 | 目标按 `instanceId + sessionId` 计；`newSession` 派发没有既有 thread，此闸不适用 |
| ④ 上限 | `WAKE_LIMIT` | `wakeMaxPerThread > 0` 且累计唤醒数 ≥ 它 | 累计唤醒数同样按目标计，只在**真的投递成功**时 +1 |

- **顺序固定**：SILENT → TOO_SHORT → COOLDOWN → LIMIT（静默是运维总开关，不该被别的闸的措辞盖住）。
- **计数只在进程内**：`Map<instance\0session, {lastWakeAt, count}>`，**不新增 schema 字段、不改
  `schema_version`、不做迁移**。代价：插件重启后计数清零（唤醒是即时风险，重启重新计数可接受）。
- 命中后的返回文本带稳定码与处理建议（例如"把任务写具体"或"等冷却期"），事件 `dispatch.suppressed`
  的 payload 含 `reason`（稳定码）/ `task_id` / `target_instance` / `target_session` / `chars` 等；
  远端板禁止客户端写审计时事件降级为无（返回文本仍给稳定码）。
- **默认全关**时行为与 0.5 完全一致：不读表、不落事件、连闸门判断都不会命中。

## 四条不变量（这是这个插件真正的价值）

**远端模式下这四条一条都没有放松**，而且实现方式比单机更硬：

1. **模型自报不算证据。** `mesh_task_report` 里 `executed` / `outcome` 是模型给的，
   但**是否可采信由代码判定**：判 pass 必须给 `evidenceRef`，且物证得真的存在，
   sha256 由代码实算。模型说"我保证成了"没有用。
   - 单机：读本机磁盘算哈希。
   - 远端：客户端只递**字节**，`sha256` 由**板服务**算，客户端连指定哈希的机会都没有。
2. **没证据不能完成。** 空证据集、证据全不可采信、最后一条可采信证据是 `fail` 或 `unknown`，
   四种情况一律拒绝，原因具体到代码（`NO_EVIDENCE` / `NO_ADMISSIBLE_EVIDENCE` / `LATEST_FAIL` / `LATEST_UNKNOWN`）。
   - 远端：门禁跑在**板服务的写事务里**，客户端没有绕过路径。

3. **被拒不吞审计。** 门禁拒绝的 `task.gate_rejected` 事件写在**另一笔已提交事务**里——
   写在主事务里会被回滚吃掉（同一个坑在另一个项目已经踩过）。
4. **投递成功 ≠ 任务完成。** `mesh_dispatch` 如实返回 `delivered` 与 `reason`
   （`session-not-live` / `unreachable` / `peer-not-configured` …），绝不把没投出去说成派出去了。

## 安装

把仓库克隆到本地任意目录，再以本地目录方式装进某个 profile：

```powershell
git clone https://github.com/alllllllllli/dsh-team-mesh.git
dsh plugin --profile <profile> add "file:<克隆目录的绝对路径>"
```

`dsh plugin` 只是把参数转给 pnpm；顺手会把 `dsh-team-mesh` 加到该 profile
`package.json` 的 `dsh.profile.bundles` 里，插件因此进入合成树。

> Windows 上路径含空格时整段加引号，例如 `"file:C:\path with space\dsh-team-mesh"`。

**生效需要重启 DSH**：`desktop` profile 由 Electron 应用独占管理，
`dsh --profile desktop --dump-config` 会直接报
`profile "desktop" is managed exclusively by the Electron application`，
所以"合成树里有没有它"只能等应用重启后从插件页/工具列表确认
——重启后能看到 `mesh_` 前缀的工具即为安装成功。

> **装完要回读 `fiberPhase`**：`enabled: true` 不代表插件起来了。安装副本缺文件时，
> 插件页会是 `enabled: true` + `fiberPhase: null`（fiber 压根没建，工具自然也没有）。
> 判定与处置见 [`docs/dev/0.4.0-跨端验证与安装排障-20261121.md`](docs/dev/0.4.0-跨端验证与安装排障-20261121.md)。

卸载：

```powershell
dsh plugin --profile <profile> remove dsh-team-mesh
```

板文件位置：`$DSH_HOME\team\team.db`（Windows 默认在 `%USERPROFILE%\.dsh\team\team.db`）。
要换位置，在 profile 里给插件加 `config: { boardPath: '...' }`。

## 验证过什么（2026-11-07 本机实测）

```
node --test "test/*.test.mjs"      → 77 tests / 77 pass / 0 fail      （v1 39 + v2 22 + v3 16）
node tools/e2e_remote.mjs          → 24 项跨机，0 失败                （A/B/C/D 四组）
node tools/e2e_v2.mjs              → 29 项 v2，0 失败                 （a/b/c/d + d2 + 门禁）
node tools/mutation_remote.mjs     → 6 个跨机变异全被抓，drift=0
node tools/mutation_v2.mjs         → 7 个 v2 变异全被抓，drift=0
node tools/mutation_filter.mjs     → 6 个噪声过滤变异全被抓，drift=0
node tools/mutation.mjs            → 5 个单机变异全被抓，drift=0
node tools/smoke.mjs               → 13 项端到端，0 失败
node tools/verify.mjs              → 17 项验收（源/装哈希一致、v2 列已迁移等）
node tools/client_cli.mjs health   → 板服务可达
```

### v3 噪声过滤（`test/inbox_filter.test.mjs`，16 项 + 6 个变异）

| 组 | 验什么 |
| --- | --- |
| **a** | 全是 `peer.event` 的两轮：不注入内容，但游标前进；下一轮真实事件能浮出 |
| **b** | `peer.event` 夹在中间：后面的 task 事件下一轮就浮出，**不被饿死**（逐轮推进验证 10 条真实事件全读到） |
| **c** | `excludeKinds: []` → 不过滤，行为与改动前一致；自定义种类只排它 |
| **d** | 走真实 `agent/pre-step` 钩子：纯噪声不产生注入消息 |
| **e** | 摘要如实写明过滤掉多少条 |

变异测试 F1~F6 覆盖：纯噪声不前移、游标跳到全表最大、不按 kind 过滤、
不放大采集窗口、钩子路径不前移、忽略 `excludeKinds` 配置。
**F2（游标跳全表最大）第一次没被抓到** —— 因为我的 b2 断言太宽松，第二轮只要
"还能注入"就算过，而实际上注入的可能是重复的旧事件。改成"必须读到全部 10 条真实事件"
后才抓到。这条记在下面。


### v2 的四项验收（`tools/e2e_v2.mjs`，29 项）

| 组 | 验什么 | 结果 |
| --- | --- | --- |
| **a** | 投递成功但 60s 内无 ack → `ack_state=timeout`，留 `task.ack_timeout` 事件，列表显式标 `ACK_TIMEOUT`；且投递失败**不会**被误判成超时 | 5/5 |
| **b** | claim 后停心跳 → 租约过期标 `stale` + `lease.stale` 事件，列表标 `STALE`，可被接管并留 `lease.taken_over` | 6/6 |
| **c** | 对端完成但**不主动发消息** → 发起方下一轮经 `agent/pre-step` 自动看到 done 事件与任务状态 | 3/3 |
| **d** | 连跑两轮：第二轮无新事件不注入；有新事件只注入新增；游标正确前移；按 session 隔离；注入失败游标不动 | 5/5 |
| **d2** | 同上但走**真实钩子**路径（不是 `deliverInbox` 直调），含 `makeMessage` 抛错与 limit 截断 | 6/6 |
| **门禁** | 四条不变量在 v2 下没有被放松 | 3/3 |

### v2 变异测试（`tools/mutation_v2.mjs`，7/7）

| 变异 | 改坏什么 | 结果 |
| --- | --- | --- |
| N1 | 超时不标 `ack_timeout`（永远 pending） | 被抓 |
| N2 | 租约过期不标 `stale` | 被抓 |
| N3 | stale 后仍不许接管 | 被抓 |
| N4 | 注入后不前移游标（每轮刷屏） | 被抓 |
| N5 | 游标跳到全表最大 seq（跳过中间事件） | 被抓 |
| N6 | 注入失败也前移游标（消息永久丢） | 被抓 |
| N7 | 列表不显示 STALE/ACK_TIMEOUT 标记 | 被抓 |

**N4/N5/N6 第一次全部漏网。** 原因不是脚本坏了，而是我的 d 组测的是 `inbox.js` 的
`deliverInbox`，而被变异的代码在 `inboxHook.js` —— **测的不是被改的那条路径**。
补了 d2 组（走真实 `agent/pre-step` 钩子）后才 7/7。这条错误值得记：
"测试全绿"和"测试覆盖到你改的那行"是两件事。


### 跨机 e2e 的四组验收（`tools/e2e_remote.mjs`，24 项）

| 组 | 验什么 | 结果 |
| --- | --- | --- |
| **A** | A建任务 → B看见 → B认领 → B报真实证据 → B完成 → A看到 done → 事件流可回放且顺序对 | 7/7 |
| **B** | 无证据 / 自报无 ref / 路径不存在 / 伪造 blob 哈希 / blob 不自洽 / 哈希形状非法 —— 全拒且留痕 | 8/8 |
| **C** | 断板、密钥错、服务中途停、对端只收不回：全部明确失败、可诊断、不卡死、不静默成功 | 4/4 |
| **D** | 单机模式未被破坏（本地板同步可用、`file://` 与裸路径哈希一致） | 2/2 |

其中 C 组是**最关键的一组**：它证明"连不上"不会变成一个假的成功。
实测数据：板服务停掉后 `list` 在 **338ms** 内返回 `BOARD_UNREACHABLE` 并带诊断提示
（"检查板服务是否在跑、隧道是否断开、endpoint 是否写对"）。

### 跨机变异测试（`tools/mutation_remote.mjs`，6/6）

"24 项全过"本身不算证据 —— 得证明这些测试真的会红。所以把实现故意改坏：

| 变异 | 改坏什么 | 结果 |
| --- | --- | --- |
| M1 | 跨机时不上传物证，直接发本机路径 | 被抓（A组证据步骤红） |
| M2 | `complete` 跳过门禁直接改状态 | 被抓（反例1红） |
| M3 | 删掉 blob 哈希的形状校验 | 被抓（反例6红） |
| M4 | 不校验 blob 的 key 与内容自洽 | 被抓（反例5红） |
| M5 | 网络错误吞成"成功" | 被抓（C组断板红） |
| M6 | 关掉共享密钥校验 | 被抓（C组密钥错红） |

M3/M4 第一次**没被抓到** —— 因为当时的用例只覆盖了"形状合法但板上没有"这条路径，
没有覆盖"形状非法"和"库里 key 与内容不自洽"。补了两条针对性用例后 6/6。
这一步是必要的：如果不做变异测试，这两条防御纵深等于没测。

- **契约**：13 个 spec 全部用**宿主真实的 `defineTool`**（从 `app.asar` 解出来的同一版本）编译通过；
  另有一条反向对照，证明"用宿主不认的 schema 关键字会抛错"，以免这条测试变成摆设。
- **门禁**：`working → done` 缺迁移、抢占、空证据、先过后挂、unknown、审计丢失——每一项都有用例，
  而且对应变异确认会变红。


### 在真实 DSH 宿主里跑通过（2026-11-07 18:44）

装进隔离 profile 后启动该 profile，**板文件被真实创建**，这是 `apply()` 在宿主里跑成功的硬证据：

```
%USERPROFILE%\.dsh\team\team.db        4096 B   创建于 18:44:51
表: dispatch, event, evidence, meta, sqlite_sequence, task
meta: [{"key":"schema_version","value":"1"}]
journal_mode: wal
```

由此确认三件事，都不是推测：

1. 宿主里 `import('@deepseek-ai/dsh-tools')` **能解析**，不需要 `DSH_TOOLS_PATH`。
   （profile 的 `node_modules/@deepseek-ai/` 下只有 cosmokit 与 schemastery，没有 dsh-tools；
   说明宿主加载插件时把自己的模块图暴露给了插件 —— `dsh-video-storyboard` 能工作也是同一个原因。）
2. `apply(ctx, config)` 被调用且**没有走进我的 catch 分支**——走进去了只会返回空 disposer，
   不会 `mkdir` + 建表。
3. 建表 DDL 在真实宿主的 `node:sqlite`（Node 24.21）下执行成功，`journal_mode` 真的是 `wal`。

## 远端模式：在第二台设备上开启

三件事：主机起板服务 → 第二台设备配 endpoint → 用 CLI 确认通。

### 1. 主机起板服务

只有**一台**主机需要起它（板就住在这台上）。要不要占端口由你定，这里默认 `13090`，
刻意避开 `13080/13081/13084/13085/13087`。

```powershell
# 密钥：两边必须一致。没有密钥时所有写操作会被拒绝（fail-closed，不是放开）
$env:DSH_TEAM_BOARD_TOKEN = "<自己定一个足够长的随机串>"
$env:DSH_TEAM_BOARD_PORT  = "13090"          # 可选，默认 13090
$env:DSH_TEAM_BOARD_HOST  = "127.0.0.1"      # 走 SSH 隧道就绑回环，别直接暴露到 0.0.0.0
$env:DSH_TEAM_BOARD_DB    = "C:\path\to\team.db"  # 可选，默认 $DSH_HOME/team/team.db

node src/server.js
```

起来后会打印：

```
[board] listening on http://127.0.0.1:13090
[board] db = C:\...\team.db
[board] auth = token 已配置
```

> **为什么绑 127.0.0.1**：板服务本身没有 TLS。走 SSH 隧道时它只需要在本机回环上可达，
> 对外由隧道负责加密。直接 `0.0.0.0` 暴露等于把明文密钥送出去。

### 2. 第二台设备配 endpoint

在第二台设备的 profile 里给插件加两项配置：

```yaml
- id: dsh-team-mesh
  config:
    boardEndpoint: 'http://127.0.0.1:13090'   # 隧道在本机落地的地址
    boardToken: '<与主机相同的密钥>'
```

或用环境变量（避免密钥写进配置文件）：`DSH_TEAM_BOARD_ENDPOINT`、`DSH_TEAM_BOARD_TOKEN`。

关键点：**`boardEndpoint` 指向的是"本机上隧道落地的那个地址"，不是主机的公网 IP。**
本仓库验证时看到的就是这种形态 —— `127.0.0.1:13081` 实际是 `sshd` 在 `Listen`，
`cordis.patch.yml` 里写明"经 PC 侧反向隧道落在本机 13081"。板服务同理，只是换个端口。

装配期就会做一次 `/health` 自检：连不上、或密钥不对，**插件加载时直接报错并说明原因**，
不会拖到模型第一次调用才炸。

### 3. 确认真的通了（不用启动 DSH）

```powershell
$env:DSH_TEAM_BOARD_ENDPOINT = "http://127.0.0.1:13090"
$env:DSH_TEAM_BOARD_TOKEN    = "<同一密钥>"

node tools/client_cli.mjs health
```

期望看到 `✔ 板服务可达`、`service=dsh-team-mesh board`、`schema=1`。
然后可以用 CLI 走完整闭环（这一步跨进程、跨机器都成立）：

```powershell
node tools/client_cli.mjs create --title "跨机测试"
node tools/client_cli.mjs claim  --task t-xxxxxxxx
node tools/client_cli.mjs report --task t-xxxxxxxx --ref "C:\path\proof.txt" --note "做完了"
node tools/client_cli.mjs complete --task t-xxxxxxxx
node tools/client_cli.mjs events --task t-xxxxxxxx
```

`report` 会给物证算哈希并打印**服务端算的**和**本地算的**两个值，两边必须一致：

```
已上传并按内容寻址：blob://sha256:60071572...7d88
  sha256（服务端算）=60071572901e...ee7d88  52 字节
  ✔ 两边一致
```

### 回滚到单机

把 `boardEndpoint` 从配置里删掉（或注释掉），重启 DSH 即可。
板服务可以一直停着 —— 单机模式根本不连它，行为与 0.1.0 完全一致：

```powershell
# 完全卸载
dsh plugin --profile <profile> remove dsh-team-mesh
```

回滚不影响数据：单机的 `team.db` 一直在原地没被改动；远端板的数据在板服务那台机器上。

## 跨机证据是怎么校验的（这块值得单独说）

单机模式里 `evidenceRef` 是本机绝对路径，比如 `F:\proof.txt`。**这在别的机器上不存在**，
于是门禁只会判"文件不存在"，跨机永远无法完成。

远端模式改成两段：

```
产出端（B 机器）                        板服务（主机）                      验收端（A 机器）
  本机文件 F:\proof.txt
        │ 读字节
        ▼
  POST /blob/put  ────字节───────▶  自己算 sha256
                                    存进 blob 表（key = sha256）
                                           │
                                    返回 blob://sha256:<hash>
        ◀──────────────────────────────────┘
        │ 用这个引用报证据
        ▼
  POST /task/report  ─────────────────▶  按 key 取字节、再算一次哈希核对
                                           │ 自洽才判可采信
                                           ▼
                                    门禁通过 → done
```

关键性质：

- **模型没有机会自报哈希。** 它只给一个本机路径或一段说明；哈希是板服务对字节算的。
- **`blob://sha256:<hex>` 是内容寻址。** 引用本身就是哈希，所以"哈希不一致"这件事
  在表示层就不可表达 —— 想伪造只能伪造一个板上不存在的 key，而那会被判"对象不存在"。
- **防御纵深**：取出的字节还会再算一次哈希与 key 比对。就算 blob 表被人改过，
  key 与内容不自洽也照样拒绝（有专门用例，见 `docs/evidence/`）。
- **不存在的路径不会被"上传失败"变成合格证据。** 客户端只在 `fs.existsSync` 为真时上传；
  不存在就原样发给服务端，由服务端判"不存在"并拒绝。

## 没验证什么（不隐瞒）

| 项 | 状态 | 原因 |
| --- | --- | --- |
| 真实两台物理机（各自独立的 DSH + 真实 SSH 隧道）跨机闭环 | **已验证（0.4.0 双机验证）** | 真实 mcloud ↔ server 两台机器、临时板 + 真实 HTTP：**8/8 场景、154/154 断言通过、exit 0**；证据 `verify/evidence/run-20261114171435-364d85609d/`。注意：验证客户端是独立 Node 进程，不是真实 DSH 宿主（见下一行） |
| 真实两个 DSH 实例之间的 `mesh_dispatch` | **未实测** | 双机验证的客户端是独立 Node 进程（`RemoteBoard` / 裸 HTTP），没走 `mesh_dispatch` → interconnect → 对端 DSH 会话；需要两个真实 DSH 宿主加载本插件并重启 |
| 真实 DSH 宿主（隔离实例）的插件加载/激活 | **激活层已验证 / 工具注册表级未观测** | 隔离 `DSH_HOME` + profile 真实启动 0.4.0：stderr 无 pending/failed、`apply()` 跑完（板文件创建、只读验收 16 项 15 通过）、`src/spec.js` 实测 13 个工具；但 `已加载：13 个工具` 是 **info 日志**，CLI 启动下不导出，且无注册表导出/模型调用 → **未拿到宿主工具注册表级证据**。复现见 `docs/dev/隔离宿主启动与验证.md` |
| 真实 DSH 宿主里的总管分流（`sessionController.create()` / `prompt()`） | **未验证** | 签名按 `app.asar` 核对 + 契约锁钉住 AbortSignal；首次 `mode:'queue'` prompt 是否被接受、是否真的起跑并 ack、是否 spawn 子会话，均未在活宿主跑（隔离实例只验证到激活层与配置解析，无模型调用）。在用 DSH（mcloud / server / pc-ky614）插件文件已是 0.4.0 但**未重启**，重启后才真正加载（见 `docs/dev/0.4.0-部署记录-20261115.md`） |
| 生产板服务换新代码（GC / 落盘审计 / 限流 / `POST /task/adopt`） | **已完成（板服务侧）** | 2026-11-15 生产板已重启加载 0.4.0（新 PID/启动时间见部署记录），GC / 落盘审计 / 限流 / adopt 已生效；`schema_version` 仍 4、`adoption.allow_unverified=false`。三处 desktop profile（mcloud / server / pc-ky614）的 **DSH 均未重启**，插件侧仍是旧代码 |
| 生产库上的真实 blob GC（会删多少 / 下游是否报"对象不存在"） | **已完成首轮** | 2026-11-15 首次 sweep 回收 1 个无引用孤儿 blob（约 175 小时龄、7775 B）；`kept_referenced=6` / `kept_fresh=8` / `remaining=14` / `failures=0`。长期回收与磁盘变化仍需观察（被引用的一个没删） |
| 0.4 三块功能的变异测试（mutation） | **未做** | dispatcher / 板硬化 / adopt 只有针对性用例与断言，既有 mutation 脚本未扩展；"这些用例真的会变红"没有变异证明 |
| 真实 OS 级 PID 复用 | **未验证** | 双机验证用"同 pid + 不同 start_sec"精确触发 `PID_REUSED` 判定分支（等价输入），没制造 OS 真把同一 pid 分配给新进程的巧合（不可控、低概率）；建议以单测注入覆盖为准 |
| 板服务在租约存续期间重启 | **未验证** | 板进程身份变化对 stale / 先占判定的影响，未在两机场景覆盖 |
| 进程内定时 sweep 路径 | **部分（生产已跑单轮）** | 双机验证用确定性显式 `POST /sweep`（`DSH_TEAM_BOARD_SWEEP_MS=0`），当时未跑定时器；2026-11-15 生产板重启后由**进程内定时 sweep** 完成首轮回收（部署脚本未外部触发 `POST /sweep`），定时器路径已真实跑过；多轮长驻/空转稳定性仍未单独长跑 |
| 审计 JSONL 原始文件进证据 | **未验（证据链缺口）** | 双机验证的板审计 `.jsonl` 原始文件因远程采集一次超时未进证据目录；审计事实改以 `/events` HTTP 导出为准（覆盖了全部断言）。非产品缺陷 |
| 审计跨天滚动 / 断电丢行 / 高并发限流 | **未验** | 只验了单日文件命名与追加、静态阈值；没有跨天等待、没有压测、没做掉电测试 |
| 对端会话被唤醒（`resume: true`）的行为 | **未实测** | 会真的花对端的模型额度 |
| 并发的两个实例同时认领 / 两个总管同时处理同一条派发 | **部分** | 用两个 `Board` 指向同一文件 + 两个 CLI 进程验了互斥；总管竞态靠"cursor 先写"降低风险，没做并发压力测试 |
| 板服务长期运行的稳定性（内存/连接泄漏） | **未验** | 只做了秒级验证，没有长跑 |
| Linux/macOS | 未验 | 本次范围只要 Windows |

> 0.4.0 的双机交叉验证**已完成**（8/8 场景、154/154 断言，见下文「0.4 双机交叉验证」）。
> 它覆盖的是"真实两台机器 + 真实 HTTP 板 + 真实子进程 worker"，**不等于**"两个真实 DSH 宿主 + interconnect 派活"，
> 后者仍在表里标未实测。
> 2026-11-15 生产板已重启加载 0.4.0（板服务侧生效）；三处 desktop profile 的 DSH 未重启，插件侧待重启生效。
> 真实宿主加载已用**隔离实例**验证到**激活层**（详见 `docs/dev/隔离宿主启动与验证.md`）。
> 详见 [`docs/dev/0.4.0-部署记录-20261115.md`](docs/dev/0.4.0-部署记录-20261115.md)。


## 我要怎么测

分三层，从便宜到贵。**第 1 层不用重启、不用花钱**，出问题基本都在那里。

### 第 1 层：环境检查（10 秒，随时可跑）

```powershell
cd <克隆目录>
node tools/verify.mjs
```

它按证据强弱查 16 项，全绿才说明"装对了 + 加载了 + 在跑"：

| 查什么 | 不过说明什么 |
| --- | --- |
| 源码与装入副本哈希一致 | **最常见**：改过代码但副本是旧的（`pnpm add` 会判"已最新"而跳过，必须 `remove` 再 `add`） |
| 副本声明了 `inject: interconnect` | 跨实例派活会不可用（`ctx.interconnect` 读到 undefined） |
| profile 的 dependencies 与 bundles 都有它 | 装了但没进组合，宿主不会加载 |
| 板文件存在 + 表齐全 + WAL | `apply()` 没跑过 → 没重启，或走进了 catch 分支 |
| 事件表有内容 | 插件加载了但事件订阅没生效 |
| 有可采信证据 | 门禁闭环没真正跑过 |

### 第 2 层：在会话里让模型真调（验证"工具对模型可见"）

这一步只能在新会话里做，因为工具列表在会话启动时固定。**随便开一个新会话**，说：

> 用 mesh_task_create 建一个任务，标题叫"测试"，然后 mesh_task_list 列出来

看到建出 `t-xxxxxxxx` 并能列出来，就说明工具真的注册到模型侧了。

想验门禁，接着按这个顺序说（每一步的**预期**都写好了，对不上就是有问题）：

| 你说 | 预期结果 |
| --- | --- |
| `mesh_task_complete`（不报证据直接完成） | 拒绝，原因含 `NO_EVIDENCE` |
| `mesh_task_report` executed=true, outcome=pass, note="我保证做完了"（**不给 evidenceRef**） | 记录成功但**可采信：否**，理由"判 pass 但没有 evidenceRef" |
| `mesh_task_complete` 再试一次 | 仍然拒绝，原因含 `NO_ADMISSIBLE_EVIDENCE` |
| `mesh_task_report` 带一个真实文件的绝对路径 + outcome=pass | **可采信：是**，并打印实算的 sha256 |
| 自己用 `Get-FileHash` 算同一个文件 | 两个哈希**必须一致**——一致才证明它是真读盘算的，不是抄模型自报的 |
| `mesh_task_complete` | 完成，状态 `done` |

### 第 3 层：跨实例派活（最贵，会打扰另一个实例）

```powershell
# 另开一个 DSH 实例（比如 headless profile），确认它也有本插件
dsh plugin --profile <profile> add "file:<克隆目录的绝对路径>"
```

然后在会话里：

> 用 mesh_peers 带上 includeSessions，告诉我有哪些对端和活会话

能列出 `pc-ky614` 与它的会话 id，就说明 `ctx.interconnect` 通了。
再用 `mesh_dispatch` 把任务派到那个会话 id，看返回的是 `已投递` 还是 `未投递 + 原因`
（`session-not-live` / `unreachable` / `peer-not-configured`）。

### 只想看板里有什么

```powershell
node tools/verify.mjs          # 含最近 6 条事件
```

或者直接读 `%USERPROFILE%\.dsh\team\team.db`（SQLite，WAL 模式）。

### 回归：不能压坏原有功能

```powershell
node --test "test/*.test.mjs"      # 39 tests，应全绿
node tools/mutation.mjs            # 5 个单机变异必须全被抓、drift=0
node tools/smoke.mjs               # 13 项端到端
node tools/e2e_remote.mjs          # 24 项跨机（A/B/C/D 四组）
node tools/mutation_remote.mjs     # 6 个跨机变异必须全被抓、drift=0
```

## 实测记录：踩到并修掉的四个真问题

**① `pnpm add` 不会更新已装的 `file:` 依赖。** 改完源码直接 `dsh plugin add` 输出 `Already up to date`，
装入副本的哈希仍是旧的 —— 重启也不会生效。**必须 `remove` 再 `add`**，并用 `verify.mjs` 的哈希对照确认。

**② `inject` 少写一个服务，跨实例派活会静默失效。** 最初写的是 `inject: ['tools']`，
结果 `mesh_peers` 报"本实例上没有 interconnect 服务"，但同一时刻 `peer.event` 事件照收不误
——因为订阅事件走 `ctx.on`（不要求注入），读 Service 走 `ctx.interconnect`（**要求注入**）。
两者表现不一致正好把它暴露出来。改成 `inject: ['tools', 'interconnect']`。

**③ 变异测试第一次没抓到两条防御纵深。** 跨机变异里 M3（删掉 blob 哈希形状校验）和
M4（不校验 key 与内容自洽）**首次全部漏网** —— 因为当时的用例只覆盖"形状合法但板上没有"，
没覆盖"形状非法"和"库里 key 与内容不自洽"。补了两条针对性用例后 6/6。
教训：变异测试不是走形式，它恰好指出"哪些代码写了但从没被执行过"。

**④ 反例用例一度因为别的原因失败，看起来却像通过。** 用 CLI 测"路径不存在"时忘了给 `--note`，
结果报的是 `INVALID_FIELD: note 不能为空` —— 它**确实失败了**，但失败原因不对，
等于那条证据校验根本没被测到。补上 note 后才真正验到 `evidenceRef 文件不存在`。

## 开发

`@deepseek-ai/dsh-tools` 打在 `app.asar` 里，普通 node 进程 import 不到。
`tools/vendor_deps.mjs` 会把它连同依赖从 asar 解到 `vendor/node_modules/`（迭代解析缺包），
契约测试就用这一份真实 `defineTool`。

```powershell
node tools/vendor_deps.mjs        # 解 dsh-tools 及其依赖（约 11 个包）
node --test "test/*.test.mjs"     # 全量测试
node tools/mutation.mjs           # 单机变异测试
node tools/smoke.mjs              # 端到端冒烟（不启动 DSH）
node tools/e2e_remote.mjs         # 跨机 e2e（自己起板服务，随机端口）
node src/server.js                # 起板服务
node tools/client_cli.mjs health  # 板服务运维客户端
```

- `tools/asar.mjs` — 零依赖 asar 读取器（`list` / `extract`）。头部布局踩过坑，注释里写了实测值。
- `DSH_TEAM_DEBUG=1` — 让 `apply()` 把加载错误抛出来（默认吞掉并记日志 + 写诊断文件，因为插件坏了不该让应用起不来）。
- `DSH_TEAM_STRICT=1` — 同上但用于生产排障（0.5）：加载失败直接抛错让 DSH 启动失败，代价是应用起不来。
- `DSH_TOOLS_PATH` — 本地开发时指向 `dsh-tools/lib/index.js`，让 `apply()` 能解析到它。
- `DSH_TEAM_BOARD_TOKEN` / `DSH_TEAM_BOARD_PORT` / `DSH_TEAM_BOARD_DB` — 板服务的配置。
- `DSH_TEAM_BOARD_ENDPOINT` / `DSH_TEAM_BOARD_TOKEN` — 客户端配置（CLI 用）。

## 插件没加载上怎么查（0.5）

症状：DSH 能正常启动，但 `mesh_*` 工具一个都不见了 / 模型说没有这些工具；日志里可能只有一行 error。
0.4 及以前这就是"静默空壳"（`apply()` 吞异常只写日志，然后返回空 no-op）。0.5 起失败会留下两样证据：

> 0.6.1 起**远端板连不上默认不再走到这里**：插件会降级到本地板照常加载，证据落在同目录的
> `mesh-degraded.json`（见「远端板不可达时的降级行为（0.6.1）」）。只有 `boardFallback: 'fail'`，
> 或降级时本地板本身也起不来，才会出现 `mesh-load-error.json`。

1. **诊断文件**：与板库同目录的 `mesh-load-error.json`
   （默认 `$DSH_HOME/team/mesh-load-error.json`；配了 `boardPath` 就跟着它走）。
   内容：`time` / `version` / `boardEndpoint` / `error.message` + `error.stack`（前 2000 字符）/ `hint`。
2. **日志**：error 级，**带诊断文件路径**。

装载成功时会**自动删掉**上一份遗留的诊断文件 —— 看到它存在，就说明最近一次加载确实失败了。

排查顺序：

1. 读 `mesh-load-error.json`，先看 `error.message`（最常见：连不上远端板 / 板服务没起 / `boardToken` 不对）；
2. 远端模式先 `curl http://<板地址>/health`，确认板服务活着、`schema_version` 对得上、密钥能用（拿写操作验，别只看 GET）；
3. 要**让 DSH 启动失败以暴露问题**（而不是继续静默）：设 `DSH_TEAM_STRICT=1`
   （老开关 `DSH_TEAM_DEBUG=1` 也会抛错）；确认问题后记得撤掉，否则插件一坏 DSH 就起不来；
4. 单机模式排障：清掉 `boardEndpoint` 回到本机板。

> 默认仍是"插件坏了不拖垮宿主"：`apply()` 吞掉异常并返回空 disposer。区别只是**现在失败可发现**——
> 有文件、有路径、有 stack，而不是只有一行没人看的日志。

## 已知限制

- 单机模式下板是**单机共享**的（跨机请用远端模式，见上文）。网络盘共享 SQLite **不推荐**：
  SQLite over SMB 的锁不可靠，WAL 尤其容易损坏。
- 远端模式**只有一个板服务**（单点）。板服务停了，所有设备的写操作都会失败 —— 但它是
  **明确失败**（`BOARD_UNREACHABLE`），不是静默成功。没有做多副本 / 故障转移。
- **降级不是切换**（0.6.1）：远端连不上时插件用本地板继续工作（`boardFallback: 'local'`，默认），
  但**不会自动切回**；降级期间跨机任务不会同步，恢复后需重启 DSH。降级保的是"本机可用"，
  不是"跨机一致"。
- **自动重派默认是关的**（0.5 `autoRedispatch: false`）：打开后也只覆盖"本进程真的投递成功过、
  之后被标 stale"的任务；登记表在内存里，插件重启后就不知道"这条任务是本实例派的"了。
  远端板上客户端不能写审计，`task.redispatched` / `task.notify_*` 事件只在本地板可写时落盘
  （远端模式下降级为本机日志，重派次数用进程内计数兜底）。
- 没有成员/角色概念：只有会话（session）与任务。原型阶段刻意不引入（总管 dispatcher 是**会话级配置**，
  不是角色系统）。
- `mesh_dispatch` 的跟踪止于**回执 + 完成事件**：对方接了之后是否真的在干、干到哪一步，只能看共享板上的
  租约 / 证据 / 事件；0.5 起 `notifyOnComplete` 默认会在任务 `done` / `canceled` 时推一条短消息，
  但它**不跟踪中间过程**。0.6 起通知优先走本机会话直投（`sessionController.prompt`），本实例没有
  会话能力/会话不活跃时才降级到 interconnect（见「派发之后（0.5）」）；直投路径依赖宿主签名，
  **未在真实 DSH 宿主里实测**。
- **唤醒限速的计数在进程内**（0.6）：`wakeGuard` 打开后，同一目标的冷却/上限计数存在内存 Map 里，
  插件重启即清零。要跨重启限速得落盘，本版按"不新增字段、不做迁移"的约束**不做**。
- **对端诊断的边界**（0.6）：`mesh_peer_probe` 的 TCP 探测只证明"这个 host:port 有人监听"，
  证明不了"那个监听者就是这个对端实例"；token / instanceId 不一致需要看握手结果或对端日志
  （`peers()` 不暴露最后错误字段，插件只能如实并列候选原因）。origin 是 self 解析函数时无法探测 TCP。
- 板服务硬化后仍有边界：审计 append **不 fsync**（崩溃/断电可能丢最后几行）；限流是固定窗口
  （边界允许约 2 倍突发），按 `socket` IP + token 指纹分桶 —— 前面若加了反向代理，所有调用方会共用
  代理 IP（此时 token 指纹仍能区分密钥）。
- 总管（dispatcher）在**远端板**模式下只做了代码路径设计（`cursor` 读写都是 `RemoteBoard` 已有方法），
  没对真实板服务跑过；且远端板禁止客户端写审计，`dispatcher.*` 事件只在本地板可写。
- 收养（adopt）的"允许未验证"是**策略开关，没有审批流**：谁在什么情况下有权打开
  `allowUnverifiedAdoption` / `DSH_TEAM_BOARD_ALLOW_UNVERIFIED_ADOPT` 属于运维决策；代码只保证
  "不把未验证写成已验证"。

> 上一版列过的两条限制（`blob` 只增不删、板服务没有速率限制与落盘审计）自 0.4 起不再成立，
> 见下文「板服务安全与硬化（0.4）」对应小节。

## 板服务安全与硬化（0.4）：监听地址 / blob GC / 落盘审计 / 限流

上面「已知限制」里有两条自本版起不再成立：`blob` 不再是"只增不删"，板服务也补上了速率限制与落盘审计。四项都是**保护**，默认值按「不改变现有行为、不打断正常轮询」来定，且都能用环境变量关掉。

| 能力 | 默认 | 配置 | 要点 |
| --- | --- | --- | --- |
| 监听地址 | `127.0.0.1`（**与改造前一致**） | `DSH_TEAM_BOARD_HOST` | `/health` 新增 `listen_host` / `listen_port` / `listen_host_configured` / `listen_exposed` / `listen_hint`，启动日志也打印实际 bind 地址 |
| blob GC | **启用**，保留 7 天 | `DSH_TEAM_BOARD_BLOB_GC=0` 关；`DSH_TEAM_BOARD_BLOB_RETENTION_MS` 改保留期 | 随 `POST /sweep` 与进程内定时 sweep 一起跑；**只要 blob 还被任意 evidence 的 `ref_sha256` / `blob://sha256:` 引用就永不删除**；幂等；sweep 响应与 `/health.gc` 报计数 |
| 落盘审计 | **启用**，写板库同目录 `audit/` | `DSH_TEAM_BOARD_AUDIT=0` 关；`DSH_TEAM_BOARD_AUDIT_DIR` 改目录 | 状态变更请求追加 `board-audit-YYYY-MM-DD.jsonl`（按天滚动）；只记路由/状态/耗时/IP/actor/task_id，**不记 token、不记请求体**；写失败只 warn，请求照常成功 |
| 限流 | **启用**，每调用方 600 次 / 60 秒 | `DSH_TEAM_BOARD_RATE_LIMIT`、`DSH_TEAM_BOARD_RATE_WINDOW_MS`；`=0` 关闭 | 按「客户端 IP + token 指纹」分桶；超限回 `429` + `error.code=RATE_LIMITED` + `retry-after`；`GET /health` 豁免（看门狗不能被自己的探活打死） |

### 租约接管：`claim` 宽松 / `adopt` 三证据（0.4）

`claim` 的判据只有**时间**：`stale` 或租约过期就能接管（行为与改造前完全一致，`lease.taken_over` 留痕）。它回答不了两个问题：**原持有者是不是真的死了**、**这段租约过期后有没有被别人续过**。`mesh_task_adopt` 把这两个问题变成必须同时成立的三类证据：

| 证据 | 判据 | 记进 `lease.adopted` payload |
| --- | --- | --- |
| E1 时间 | `lease_until` 已过期，或任务已被扫描标 `stale=1` | `time.lease_until` / `expired` / `stale` / `overrun_ms`（负数表示时间上还没到、是 stale 标记放行的） |
| E2 身份 | **只有板服务与租约持有者同机时才有资格验 pid**（`os.hostname() == lease_host` 且记录里有 pid）：同机判 pid 是否消失/被复用；跨机、记录缺身份、判定者不知道自己在哪 → 一律 `unverified` | `identity.verdict` / `reason` / `checked_pid` |
| E3 事件 | 该任务最后一条租约类事件（claim / renew / heartbeat / revived）早于 `lease_until`，且之后没有任何续租痕迹 | `event.last_kind` / `last_at` / `renewals_after_lease_until` |

拒绝码是稳定契约：`ADOPT_NOT_STALE` / `ADOPT_HOLDER_ALIVE` / `ADOPT_EVIDENCE_INSUFFICIENT` / `ADOPT_EVIDENCE_UNVERIFIABLE` / `ADOPT_NOT_CLAIMED` / `ADOPT_STATE_INVALID`（HTTP 层 409）。`claim` 的旧行为未改动 —— 能证明原持有者已死时优先用 `adopt`，被拒时不要用 `claim` 绕过同一个判断。

**诚实边界（这条比功能本身重要）**：板服务在 A 机，就永远不能替 B 机断言"`pid 1234` 已经不存在了"——两台机器各有 pid 1，跨机验 pid 是伪命题。所以 E2 跨机时只能标 `unverified`，**默认策略直接拒绝**（`ADOPT_EVIDENCE_UNVERIFIABLE`）；把未验证写成已验证，比不做判定更危险。确认风险后要放行时：

```yaml
# 单机板（插件配置）
- id: dsh-team-mesh
  config:
    allowUnverifiedAdoption: true   # 默认 false
```

```powershell
# 远端板（板服务进程）：远端模式下的放行策略由板服务决定，客户端无法自我授权
# 取值 1 / true / yes / on 均可（解析口径已在本次发布前修正，见下方 P1）
$env:DSH_TEAM_BOARD_ALLOW_UNVERIFIED_ADOPT = "1"
```

放行后 `lease.adopted` 的 payload 里 `unverified=true`，工具返回文本会醒目标注"未验证收养"，`/health.adoption.allow_unverified` 报当前策略。

> **P1（本次发布前已修正，同一 0.4.0）**：早期解析只认 `true`（`=1` 会被忽略 —— 安全方向仍是默认拒绝，但会让人误以为已放行）；现在接受 `1/true/yes/on`。
> **P2（本次发布前已修正，同一 0.4.0）**：`ADOPT_EVIDENCE_UNVERIFIABLE` 的拒绝响应 detail 现在也带 `policy` 字段（与成功响应同口径），可从拒绝响应直接判断当前策略。

### 收窄到 `127.0.0.1` 的利弊

**利**：板服务没有 TLS，只有共享密钥。绑回环时网络上看不到它，跨机由 SSH 隧道负责加密与认证；隧道一断，暴露面自然归零。这是推荐部署方式，也是默认值。

**弊**：别的设备不能直连，每台设备都要各建一条 SSH 隧道/端口转发（`ssh -L 13090:127.0.0.1:13090 ...`），多一层要维护的东西；隧道挂了客户端只会看到 `BOARD_UNREACHABLE`，需要人判断是隧道问题还是板服务问题。

**什么时候才绑 `0.0.0.0`**：只有确认端口落在**受信内网或已有的加密隧道**里、且接受"共享密钥明文过网络"时才这么做。绑了之后 `/health.listen_exposed` 为 `true`，启动日志也会警告——把它接进告警，比事后发现好。

```powershell
# 推荐：只在本机回环提供服务，跨机走 SSH 隧道
$env:DSH_TEAM_BOARD_HOST = "127.0.0.1"
# 仅在受信内网/加密隧道里才这么绑（/health 会标 exposed=true）
# $env:DSH_TEAM_BOARD_HOST = "0.0.0.0"
```

## 开关总表（0.4）

完整清单（名字 / 类型 / 默认值 / 本次生产取值 / 关闭方式 / 风险）见
[`docs/dev/0.4.0-开关清单.md`](docs/dev/0.4.0-开关清单.md)（逐项对照 `src/` 代码核过）。一页版：

**插件 config（profile 里给插件的配置）**

| 开关 | 默认 | 说明 |
| --- | --- | --- |
| `boardEndpoint` | `''`（单机） | 非空 = 连远端板；装配期 `/health` 自检，连不上插件加载失败 |
| `boardToken` | `''`，回退 `DSH_TEAM_BOARD_TOKEN` | 远端板共享密钥；空则远端写操作 401 |
| `boardTimeoutMs` | `10000` | 远端 HTTP 超时 |
| `boardPath` | `$DSH_HOME/team/team.db` | 单机板路径（仅无 `boardEndpoint` 时生效） |
| `allowCreate` | `false` | 允许对端 `newSession` 在本机建会话（会花本机模型额度） |
| `createBatchLimit` / `createPollMs` | `5` / `3000` | 建会话请求每轮上限 / 轮询间隔 |
| `inbox` / `inboxLimit` / `inboxExcludeKinds` | `true` / `20` / `['peer.event']` | 自动收件箱；`excludeKinds: []` = 不过滤 |
| `dispatcherSessions` | `[]`（**总管默认关**） | 命中会话 id 的派发由插件建子会话 + 代签回执 |
| `dispatcherCwd` / `dispatcherAgentPreset` | 宿主默认 | 仅总管开启时有效 |
| `dispatcherPollMs` | `3000`（夹取 250–60000） | 总管轮询间隔 |
| `newSessionAckFloorMs` | `180000`（180s） | `newSession` 回执窗口下限；只抬回执窗口，不抬建会话等待 |
| `allowUnverifiedAdoption` | `false`（严格） | **仅单机板**；远端板由板服务策略决定 |

**插件 config（0.5 新增）**

| 开关 | 默认 | 说明 |
| --- | --- | --- |
| `autoRedispatch` | `false` | 本实例派出去的任务被标 stale 后自动补投一次；关着时与 0.4 行为完全一致 |
| `maxRedispatch` | `1` | 最多补投几次（夹取 0–10；按板上 `task.redispatched` 事件计数，无 schema 变更） |
| `redispatchPollMs` | `15000`（夹取 1000–300000） | 重派 / 完成通知共用的轮询间隔 |
| `notifyOnComplete` | `true` | 任务 `done` / `canceled` 时主动通知原派发方会话（≤200 字；无 interconnect 时降级落事件） |

环境变量（0.5 新增）：`DSH_TEAM_STRICT=1` —— 插件加载失败时**抛出**异常让 DSH 启动失败（默认吞错并在板库同目录写 `mesh-load-error.json`，见下文「插件没加载上怎么查」）。

**插件 config（0.6 新增：入站唤醒限速，默认全关）**

| 开关 | 默认 | 说明 |
| --- | --- | --- |
| `wakeGuard` | `false` | 限速总开关；`false` 时与 0.5 完全一致（不读表、不落事件） |
| `wakeNoWake` | `false` | 静默只落板：命中 `WAKE_SILENT`，不唤醒任何接收方 |
| `wakeMinTaskChars` | `0`（不检查） | 任务正文（title+brief+acceptance）少于 N 字 → `WAKE_TOO_SHORT` |
| `wakeThreadCooldownMs` | `0`（不检查） | 同一目标冷却期内再派 → `WAKE_COOLDOWN`（夹取 0–24h） |
| `wakeMaxPerThread` | `0`（不检查） | 同一目标累计唤醒上限 → `WAKE_LIMIT`（夹取 0–10000） |

> 0.6 的 `mesh_peer_probe` **没有配置项**；`mesh_peers` / `mesh_peer_probe` 的 TCP 探测超时固定 1s
> （常量 `PEER_PROBE_TIMEOUT_MS`），不做成开关 —— 它只是诊断，不该引入新的配置面。

**板服务 env（`node src/server.js` / 计划任务 `dsh-team-board`）**

| 开关 | 代码默认 | 本次生产 | 说明 |
| --- | --- | --- | --- |
| `DSH_TEAM_BOARD_HOST` / `_PORT` | `127.0.0.1` / `13090` | **`0.0.0.0`（显式）** / `13090` | 板无 TLS；绑 `0.0.0.0` 必须靠受信内网/防火墙/隧道兜底，`/health.listen_exposed` 可监控 |
| `DSH_TEAM_BOARD_DB` | `$DSH_HOME/team/team.db` | 默认 | 板库（本版无 schema 变更） |
| `DSH_TEAM_BOARD_TOKEN` / `_READ_TOKEN` | `''`（写全拒）/ = 写密钥 | 已配置 / 未单独确认 | 值不记录；空 = fail-closed |
| `DSH_TEAM_BOARD_SWEEP_MS` | `60000` | 默认 | 定时 sweep（主清扫 + blob GC）；`0` 关 |
| `DSH_TEAM_BOARD_BLOB_GC` / `_BLOB_RETENTION_MS` | 开 / 7 天 | 开 / 7 天 | 只删"无引用且超期"的 blob；被引用的永不删 |
| `DSH_TEAM_BOARD_AUDIT` / `_AUDIT_DIR` | 开 / `<板库目录>/audit` | 开 / 默认 | 状态变更追加 JSONL；写失败只 warn |
| `DSH_TEAM_BOARD_RATE_LIMIT` / `_RATE_WINDOW_MS` | `600` / `60000` | 默认 | 每调用方固定窗口；`GET /health` 豁免 |
| `DSH_TEAM_BOARD_ALLOW_UNVERIFIED_ADOPT` | `false`（严格） | `false` | 放行未验证收养；`1/true/yes/on` 才算开 |

> 关值认 `0/false/off/no`，开值认 `1/true/yes/on`（trim + 小写）；数字项非法/空值回落默认。
> 板服务 env 是**启动期读取**，改完必须重启进程才生效；部署事实与回滚见
> [`docs/dev/0.4.0-部署记录-20261115.md`](docs/dev/0.4.0-部署记录-20261115.md)。

## 总管（dispatcher）角色（0.4）：只 ack + spawn，不执行

多台机器一起用时，对端常常**只有一个活会话**，所有任务都堵在它那里：前一个任务没干完，后一个任务卡在
同一个上下文里排队，表现就是一串 `ack_timeout`。总管角色把"接信"和"干活"拆开：

```yaml
- id: dsh-team-mesh
  config:
    dispatcherSessions: ['<总管会话 id>']   # 命中列表的会话 = 总管，只分流不执行
    dispatcherCwd: 'C:\work'                # 可选：子会话的工作目录（缺省用宿主默认 cwd）
    dispatcherAgentPreset: 'default'        # 可选：子会话使用的 agent preset
    dispatcherPollMs: 3000                  # 可选：轮询共享板的间隔（默认 3000ms，250–60000）
```

派发给**本实例某个总管会话**（`task.dispatched` 的 `peer_session` 命中、`peer_instance` 是本实例、
且 `delivered=true`）的任务，插件会：

1. 从共享板读派发事件，**先把去重位点写进 `cursor` 表**（键 `dispatcher@<会话id>`，与真会话的收件箱
   游标隔离），再去建会话 —— 顺序反了会留下"建完会话但没记上 → 重启再建一个"的双开窗口；
2. 用 `sessionController.create()` 建**一个**专属子会话，用 `prompt(request, signal)` 投任务书
   （任务号 + 标题 + brief/验收标准 + claim → 干活 → 心跳 → report → complete 的固定指令）；
3. 由总管会话身份**代签回执**（`ack.acker` 落的是总管，不是子会话）。子会话任务书里已写明
   "回执已由总管代签，你不用再调 `mesh_task_ack`"。

**总管永不执行任务**：`mesh_task_claim` / `mesh_task_adopt` 命中总管会话时抛 `DISPATCHER_NOT_EXECUTOR`，
任务状态与负责人都不变。未配置 `dispatcherSessions` 时，行为与 0.3.x 完全一致（旧调用方不受影响）。

**spawn 失败不许假装受理**：create / prompt 任何一步失败 → **不 ack**、落 `dispatcher.failed`
（`stage` + `reason`，prompt 失败时带 `child_session`），那条派发保持 pending，最终由板的清扫判成
`ack_timeout`。这比"已经回执但没人干"诚实得多。

**审计事件**：`dispatcher.spawn_intent` / `dispatcher.spawned` / `dispatcher.failed` /
`dispatcher.ack_failed` / `dispatcher.skipped`。远端板禁止客户端写审计（`REMOTE_AUDIT_READONLY`），
所以远端模式下这几类事件降级为本机日志；去重位点仍走 `cursor`（`Board` 与 `RemoteBoard` 都有）。

**哪些派发总管不碰**：派给非总管会话、`peer_instance` 不是本实例、`delivered=false`（没有回执窗口，
由派发方按"信没送到"收尾）、任务已 `done`/`canceled`（落 `dispatcher.skipped` `task-closed`）、
任务已有负责人（只代签回执，不建第二个子会话，避免同一任务双开工互相抢租约）、派发窗口已结束
（`ack_state` 不是 `pending`，已 ack / 已超时）。

**诚实边界**：`sessionController.create()` / `prompt(request, signal)` 的签名与字段是对着装好的
`app.asar` 编译产物（`@deepseek-ai/dsh-api-session-controller`）逐行核对的，并用契约锁测试钉住
"prompt 第二个参数必须是 `AbortSignal`"（少传在真机必炸，桩测试不会报）；但**没有在真实 DSH 宿主里
跑过**。剩下的未验证点：新会话是否接受首次 `mode:'queue'` 的 prompt、是否真的起跑并最终 ack。
首次真机验证时盯三处：`dispatcher.spawned` 的 `child_session`、子会话是否出现 running/claim、
该任务最终是否被认领。

## `newSession` 派发的回执窗口下限 180s（0.4）

`mesh_dispatch` 的 `ackTimeoutMs` 同时牵扯两件不同的事，必须分开：

| 等什么 | 用哪个时限 | 行为 |
| --- | --- | --- |
| **建会话等待**（仅 `newSession=true`）：等对端把会话建出来 | `ackTimeoutMs`，缺省 60s | **不受下限影响**：轮询周期 3s，60s 本来就够；混成一件事会让旧用例空等 180s |
| **回执窗口**：投递成功后等对面新会话的模型起跑并 ack | `newSession=true` 时强制 **≥180000ms** | 实测一次要 **99s**，60s 必然误判成 `ack_timeout` |

- 配置项 `newSessionAckFloorMs` 可覆盖 180000；**显式给的更大值仍然生效**（取 `max(你给的, 下限)`）。
- 返回文本**永远写明实际生效的窗口**；你给的值被下限抬掉时会明确提示（`⚠ …已按 …ms 生效`），
  不让调用方以为自己的值被采纳了。
- 非 `newSession` 派发行为不变：仍是 `ackTimeoutMs`，缺省 60s。

## 0.4 双机交叉验证（已完成：8/8 场景、154/154 断言）

真实双机：客户端 mcloud ↔ 板服务 server（LAN 直连；server 上起临时板，随机端口 / 临时库 / 随机 token，
审计落盘开启，`DSH_TEAM_BOARD_SWEEP_MS=0` 由测试显式 `POST /sweep` 驱动）。
**阶段一 4/4 + 阶段二 4/4、154/154 断言通过、exit 0**；证据 `verify/evidence/run-20261114171435-364d85609d/`
（`summary.json` overall=PASS、`exit-code.txt`=0）。八个场景：

1. **跨机闭环**：`lease_host` = 客户端主机 ≠ 板服务主机；服务端实算 sha256 与客户端一致；本机绝对路径跨机
   不可采信（必须走内容寻址）；门禁放行、任务 `done`。
2. **真进程崩溃 → stale → 接管**：`taskkill /F` 真杀 worker；租约未到期 claim → 409 `ALREADY_CLAIMED`
   （不提前抢活）；到期 sweep 标 stale（跨机只认时间，`overrun_ms` 248ms）；接管留 `lease.taken_over`
   （`prev_lease_pid/start_sec` 完整）。
3. **PID 复用**：冒用旧 owner 身份 / 同 pid 不同 start_sec 两种形态均 400 `PID_REUSED`，拒绝无副作用。
4. **门禁不放松**：无证据 → 409 `NO_EVIDENCE`；最后一条可采信为 `fail` → 409 `LATEST_FAIL`；补 `pass` 后可完成。
5. **同机收养 verified**：持有者在板服务同机，硬杀后 sweep 走 dead-holder 分支（`reason=holder-pid-gone`，
   `overrun_ms` 为负）；adopt → 200：`unverified=false`、`checked_pid=true`、`verdict=adopted-verified`。
6. **跨机收养默认拒绝**：adopt → 409 `ADOPT_EVIDENCE_UNVERIFIABLE`（`unverified-cross-host`）；owner/stale 不变、
   无 `lease.adopted` 事件。
7. **显式放行（未验证收养）**：另起一块设放行策略的板 → adopt 200，但返回与审计都标 `unverified=true`、
   `verdict=adopted-unverified`、`checked_pid=false`；不存在"看起来已验证"的字段。
8. **拒绝路径非永久**：`ADOPT_NOT_STALE` / `ADOPT_NOT_CLAIMED` / `ADOPT_HOLDER_ALIVE` 均 409；随后真杀持有者
   再 adopt → 200 `adopted-verified`（判定随事实变化）。

**诚实边界**：验证客户端是独立 Node 进程而非真实 DSH 宿主，`mesh_dispatch`/interconnect 链路未覆盖；
临时板不是生产 13090，生产部署/重启与生产库 GC 仍未做（见上文「没验证什么」）。
P1/P2 两个实现缺口已在本次 0.4.0 发布前修正（同一版本，见上文「租约接管」小节）。

