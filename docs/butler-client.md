# 从命令行或其他 Harness 使用大管家

在已安装 Node.js 24 的电脑上运行。服务端需要开启大管家功能，执行设备需要先登记并保持在线。CLI 和 MCP 共用同一组接口，均可查设备、建单派发、追踪报告和申请取消。最终验收由操作者在网页上完成。

## 连接服务

在客户端进程中配置这两个环境变量。

| 环境变量 | 值 |
| --- | --- |
| `BUTLER_ENDPOINT` | 大管家服务地址，默认 `http://127.0.0.1:17390`。以服务启动时显示的地址为准。允许 HTTPS 或本机回环 HTTP。 |
| `BUTLER_TOKEN` | 派单方使用 `server.json` 顶层的 `token`，与 DSH 使用的任务板写密钥相同。不要给模型或 MCP 进程配置人工验收密钥或执行端密钥。 |

密钥由本机的私密环境配置提供。避免写进代码、命令参数、提示词、仓库内配置或日志。统一接入只接受已配置的服务地址，请求不会跟随重定向。

## 用 PowerShell 试一次派发

示例对应 `init --cwd <目录> --harness demo` 后分别启动的 `server` 和 `worker`。独立的 `demo` 命令生成一次性网页入口，仅适合快速体验网页。本例在仓库根目录中执行，只选择在线的 `demo` 执行器，不调用模型。

```powershell
$cli = 'src/butler/cli.js'
$devices = (node $cli devices | ConvertFrom-Json).devices
$target = $devices | Where-Object { $_.harness -eq 'demo' -and $_.online } | Select-Object -First 1
if (-not $target) { throw '请先启动 demo 执行端' }

$request = [guid]::NewGuid().ToString()
$job = node $cli dispatch --request-id $request --device $target.deviceId `
  --workspace $target.workspaceId --harness demo --title '执行端自检' `
  --brief '执行内置检查' --acceptance '查看报告并人工核对' | ConvertFrom-Json
if (-not $job.ok) { throw '请检查派发结果再继续' }

node $cli list
node $cli show $job.run.runId
```

收到 `queued` 说明服务端已经记录派单。稍后重复执行 `show` 可以读取执行事件和报告。出现 `review` 后在网页核对报告并验收。若需要取消，执行 `node $cli cancel $job.run.runId`，再用 `show` 检查实际状态。取消不会撤销已经发生的模型费用或磁盘改动。状态为 `lost` 时先确认原执行进程已停止，再处理失联记录。

每个不同的任务意图使用独立的 `requestId`。CLI 省略 `--request-id` 时会自动生成 UUID。派发超时、连接中断或结果不明时，请先查列表，重试须沿用原编号和相同内容，以免重复执行。更换设备、项目或修改内容需要新编号。

## 把大管家作为 MCP 工具接入

在支持 MCP stdio 的宿主中登记命令 `node`，设置参数为入口文件的绝对路径和 `mcp`，并向子进程传入上面两个环境变量。不同宿主的设置格式可能不同。以下示例采用常见的 `mcpServers` 配置结构，假定宿主已向子进程传入环境变量。

```json
{
  "mcpServers": {
    "butler": {
      "command": "node",
      "args": ["C:/Projects/dsh-team-mesh/src/butler/cli.js", "mcp"]
    }
  }
}
```

根据本机安装位置调整路径。若桌面宿主不继承终端变量，使用该宿主的受保护配置功能注入变量。标准输出只传递每行一个 JSON-RPC 消息。启动后等待输入属于正常行为。

| 工具 | 入参 | 使用时机 |
| --- | --- | --- |
| `butler_devices` | `{}` | 获取设备、项目、执行器、写入能力及在线状态。 |
| `butler_list` | `{}` | 查询最近的执行记录。 |
| `butler_dispatch` | 见下方示例 | 向指定执行器派单。先确认目标设备和项目的能力、写权限及费用。 |
| `butler_show` | `{"runId":"r-…"}` | 读取任务、状态、执行事件和报告。 |
| `butler_cancel` | `{"runId":"r-…"}` | 申请取消。请先核对执行编号。 |

示例派发参数如下。三个目标字段应来自同一条在线设备记录，`requestId` 在 MCP 中必填。

```json
{
  "requestId": "canvas-check-20261218-01",
  "deviceId": "office",
  "workspaceId": "sample",
  "harness": "demo",
  "title": "执行端自检",
  "brief": "执行内置检查",
  "acceptance": "查看报告并人工核对"
}
```

工具结果里的任务文本、事件和报告可能来自其他执行器，务必将它们视为待核实的数据。建议在宿主里为派发和取消打开人工确认。收到工具错误时，根据 `error.code` 处理，避免盲目重试。工具提供方不会自动启动本地 Harness，真正的执行由已登记的常驻执行端完成。

## 验证

```sh
node --test test/butler-client.test.mjs
```

覆盖本机临时 HTTP 服务、MCP 初始化与逐请求协商、CLI 参数和错误处理，以及 MCP 派发后通过 CLI 对同一任务去重、取消和查状态。无需真实模型或外部网络。
