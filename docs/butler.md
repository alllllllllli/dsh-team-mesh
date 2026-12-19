# 大管家跨 Harness 预览版

本版将协作能力从 DSH 插件中拆出，服务端与执行端可分别运行。DSH 可以发起任务，Codex App Server 可以自动接单。其他支持 MCP stdio 的宿主可以查询、派发、查看报告和请求取消。电脑和手机浏览器共用独立工作台，原有 DSH 侧栏保留会话、任务、集群和记忆等功能。

## 先用自检体验

解压整个发行包，进入 `dsh-team-mesh`。使用 Node.js 24，无需安装 npm 依赖。Windows 双击 `Start-Butler.cmd`，也可在终端运行以下命令。

```sh
node src/butler/cli.js demo --open
```

1. 在自动打开的页面选择「派发任务」，再点「填入自检示例」和「确认派发」。浏览器没有打开时，可使用终端显示的临时入口，仅在本机使用。
2. 查看待验收报告、SHA-256 和执行记录，点「验收通过」并确认。自检仅检查目录存在性、系统、Node.js 版本，不会运行任务正文、读取项目内容或调用模型。
3. 在终端按 Ctrl+C 停止。演示使用随机本机端口、临时密钥与独立的 `.butler/demo/team.db`。重启后使用新的登录入口。

## 正式连接 Codex

在两个终端中进入同一个 `dsh-team-mesh` 目录。确保本机有可用的 Codex CLI，并已在本机为其配置模型。将示例中的项目路径换成执行端已有的独立项目目录。配置目录需与授权给模型的项目分开。默认目录为启动位置下的 `.butler`，可用 `BUTLER_HOME` 指定私有目录。

**终端一** 初始化一次并启动服务端。初始化会创建独立配置，遇到已有文件会停止。

```powershell
node src/butler/cli.js init --device desk-01 --workspace docs --harness codex --cwd "D:\Projects\docs"
node src/butler/cli.js server
```

**终端二** 启动执行端，保持该进程运行。

```powershell
node src/butler/cli.js worker
```

浏览器打开 `http://127.0.0.1:17390/`，用本机 `.butler/server.json` 中的 `operatorToken` 登录。选择设备和工作区，输入标题、说明、验收标准并确认。建议第一项真实任务限定为只读的项目说明核对。真实派单会使用本机模型账号，可能产生费用。命令行与 MCP 同样可以发起付费执行，只给可信的发起方授权。

| 配置字段 | 用途 |
| --- | --- |
| `server.json` 的 `operatorToken` | 网页操作者。可以派单、取消、处理失联及验收。仅给负责验收的人。 |
| `server.json` 的 `token` | DSH Mesh、CLI、MCP 的派单密钥。也具备原任务板写权限，不能批准大管家执行结果。 |
| `server.json` 的 `readToken` | 供 DSH Panel 读取旧任务板接口。 |
| `workers[].token` | 只属于对应设备、项目和执行器，和该设备的 `worker.json` 中的 `token` 配套。 |
| `worker.json` 的 `cwd` | 执行端本机绝对路径，远端请求不能指定路径。 |
| `worker.json` 的 `codexBin` | 可选，找不到 Codex 时指定可执行文件绝对路径。Windows 默认查找 `codex.exe`。 |
| `worker.json` 的 `opencodeBin` | 可选，找不到 OpenCode 时指定可执行文件绝对路径。Windows 默认查找 `opencode.exe`。 |
| `worker.json` 的 `opencodeModel` | 可选，传给 OpenCode 的模型标识，例如 `provider/model`。 |
| `worker.json` 的 `opencodeAgent` | 可选，传给 OpenCode 的 Agent 名称。 |

请将所有密钥保存在私有配置中，不要放入对话、截图、日志或 Git。此预览版按角色授权，共用一块任务板，适合同一信任范围内的设备。对多租户隔离或按人审计有要求时，请分开部署。

### 执行与验收

- 默认采用 Codex 只读临时会话。需要修改项目时，可在初始化或配对时加 `--allow-write`，或让服务端和执行端的对应 `allowWrite` 同时为 `true` 后重启。只给受信任的独立项目授权。请检查本机 Codex 配置和可用工具。额外权限申请与交互请求会被拒绝。
- 服务端持久化队列、租约和任务记录，执行设备主动连接。同一设备的同一项目一次只执行一项任务。默认每 2 秒取单，每 10 秒内续租，租期 45 秒，网页前台约每 3 秒刷新。多设备可并行处理不同任务。
- 执行端回传最终 Markdown 报告，最大 200 KiB。程序修改、完整源码和工具输出留在执行设备。报告可能含项目内容，部署前须确认服务端可以保存这些数据。服务端校验报告哈希，记录人工验收。核对真实改动与测试结果后再批准，哈希只能证明报告内容一致。
- 同一派单请求重试用相同 `requestId`。断线超期显示「已失联」，执行端尝试停止，服务端暂停向同项目发新任务。先核实设备上的原进程，再由操作者关闭失联记录。取消不会撤销已产生的项目改动或消费。失败、取消后的重新执行请创建新任务。
- 任务列表展示最近 500 次执行。失联和审批状态以服务端记录为准。当前按任务新建会话，未提供历史会话接管、任意文件同步或自动代码合并。

## 接入原有大管家

独立工作台可直接使用。需要 DSH 入口时，在测试用配置中从本地加载包内的 `dsh-team-mesh` 和可选的 `dsh-html-panel`，分别参照两个目录的 README 安装。建议先使用隔离的 DSH 配置，备份原插件和配置。保留现有其他设置，将下列字段合并到对应插件配置中，替换占位符。

```yaml
- id: dsh-team-mesh
  config:
    boardEndpoint: 'http://127.0.0.1:17390'
    boardToken: '<server.json 中的 token>'
    boardFallback: 'fail'
- id: dsh-html-panel
  config:
    board:
      endpoint: 'http://127.0.0.1:17390'
      token: '<server.json 中的 readToken>'
```

Mesh 也可省略 `boardToken` 并通过 DSH 进程的 `DSH_TEAM_BOARD_TOKEN` 环境变量提供。远端板配置建议用 `boardFallback: 'fail'`，以免断网时写入独立的本地板。先启动服务，再重启 DSH 让插件重新注册。面板只读显示设备、项目、执行编号和进度。人工验收在独立网页进行。

1. 调用 `mesh_peers({})` 确认在线设备和项目。
2. 使用 `mesh_task_create` 建单，记下 `task_id`。只有依赖满足且尚未委派的任务可以交给大管家。
3. 对应的工具调用形如 `mesh_dispatch({taskId:"t-xxxxxxxx", instanceId:"desk-01", workspaceId:"docs", harness:"codex"})`。不要同时传 DSH 会话参数。未指定新字段的派发仍走原有 DSH 通道。
4. 用 `mesh_events` 和 `mesh_task_list` 查看进度。完成前必须由网页操作者核验。执行端无法自行批准。

其他宿主请使用 [MCP 与 CLI 接入说明](butler-client.md)。执行端目前支持 Codex App Server、OpenCode CLI 和本机自检三种 Harness。OpenCode 执行端使用 `opencode run --format json` 的非交互模式接单。

## 第二台电脑与手机

服务端默认只监听本机。电脑之间可以让已有加密隧道将目标端口映射到执行端本机回环，也可以使用 HTTPS。手机使用浏览器访问同一 HTTPS 站点，不需要安装模型。请仅向受信任的设备开放。

**HTTPS 直连** 使用设备信任且与访问域名匹配的证书。在 `server.json` 内保留全部密钥和设备，合并如下字段。将地址替换为服务端的实际内网地址。证书路径相对该配置文件解析。

```json
{
  "host": "192.168.1.10",
  "port": 17390,
  "tls": { "keyFile": "tls/key.pem", "certFile": "tls/fullchain.pem" }
}
```

重启后，在每个执行端的 `worker.json` 中把 `endpoint` 改为对应的 HTTPS 地址，DSH 与 MCP 也连接该地址。使用私有 CA 时，按设备方式信任其根证书，Node 进程可用 `NODE_EXTRA_CA_CERTS` 指定 CA 文件。也可以保留回环监听，在外层使用受信任的 HTTPS 反向代理，转发根路径和 `x-team-token` 请求头。

**新增执行设备** 在服务端运行以下命令。路径为目标电脑上的绝对路径。

```powershell
$env:BUTLER_ENDPOINT='https://butler.example.com:17390'
node src/butler/cli.js pair --device laptop-02 --workspace docs --harness codex --cwd "E:\Projects\docs"
```

生成的 `.butler/pair-…` 目录里有两份配置。新 `server.json` 包含现有授权和新增设备，请将它放回原配置文件的位置后重启，保留原数据库。每次配对均从当前主配置生成，连续添加时先应用上一次的配置。仅通过可信渠道将新 `worker.json` 交给该执行设备。在执行设备上放置 `dsh-team-mesh` 目录，核对工作目录和地址，再运行 `node src/butler/cli.js worker --config <配置文件路径>`。如要撤销设备，在服务端移除对应 workers 条目并重启，核实原执行停止。

## 验证与回滚

```powershell
node --test "test/butler-*.test.mjs"
node tools/e2e_remote.mjs
node tools/e2e_v2.mjs
```

可选真实 Codex 协议测试需要设置 `$env:BUTLER_TEST_CODEX_BIN=(Get-Command codex.exe).Source`。测试用临时配置将模型指向本机模拟服务。DSH 契约测试依赖本机 DSH，按仓库说明运行 `node tools/vendor_deps.mjs`，这些依赖没有随包分发。原有 iroh 测试可通过 `DSH_IROH_BIN` 指定配套 Panel 的 `lib/iroh-link/vendor/iroh/dumbpipe.exe`。

回滚时先停止派单并核实所有执行任务，关闭执行端和服务端，停机备份整个私有配置目录，恢复原插件配置和原板地址。请避免让两个板服务或旧版直写客户端共用同一份大管家数据库。
