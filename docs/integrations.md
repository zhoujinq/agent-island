# Agent 接入指南

Agent Island 启动后会生成本机配置。默认位置：

- Windows：`%APPDATA%\agent-island\config.json`
- 开发或测试可用环境变量 `AGENT_ISLAND_DATA_DIR` 指定其他目录。

配置文件包含随机令牌。不要把令牌提交到 Git、发到群聊或写入公开日志。

## Windows 11 桌面窗口零配置只读观察器（v0.5.0 默认启用）

在 Windows 11 上运行 Agent Island 便携版时，内置 `Win11AgentObserver` 会自动以只读模式（1.5 秒轮询）监听以下 5 个桌面窗口 Agent，**不需要修改任何原程序的配置**：

| Agent | 标识 | 只读数据源 | 说明 |
|---|---|---|---|
| Codex | `codex` | `%USERPROFILE%\.codex\thread_history_1.sqlite` | 读取 `thread_turns.status`，**不要改写 `config.toml` 的 `notify`** |
| WorkBuddy | `workbuddy` | `%USERPROFILE%\.workbuddy\workbuddy.db` | 读取 `sessions.status`（`active` → `completed` / `error`） |
| Antigravity | `antigravity` | `%USERPROFILE%\.gemini\antigravity\conversation_summaries.db` | 仅监听主会话（`nesting_depth = 0`）的运行态 → 空闲态跃迁 |
| 豆包工作 | `doubao-work` | `%LOCALAPPDATA%\DoubaoWork\User Data\sdk_storage\log\saman_frontend_*.log` | 从启动时 EOF 开始增量尾读 `["agent-finished"]`（仅 `source=ws`） |
| Grok Bot | `grok-bot` | `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db` | 按 `Id` / `ArrivalTime` 水位线只读增量，仅做安全分类，不落盘聊天正文 |

环境变量控制（可选）：

```powershell
# 关闭 Windows 11 本地观察器（默认在 win32 上开启）
$env:AGENT_ISLAND_WIN11_OBSERVER = "0"
# 自定义轮询间隔（毫秒，范围 500-10000，默认 1500）
$env:AGENT_ISLAND_WIN11_POLL_MS = "2000"
# 如需指定 Python 只读兜底路径（仅在 node:sqlite 不可用时生效）
$env:AGENT_ISLAND_PYTHON = "C:\path\to\python.exe"
```

可通过 `GET /v1/stats` 的 `win11_observer` 字段查看 5 路观察器的可用性、初始化状态、轮询次数和已发事件数。

> 注：命令行（CLI）方式运行的 Agent 自动通知已列入 [roadmap.md](./roadmap.md) 后续版本，下文原有 CLI / Hook 接入方式继续兼容保留。

## Claude Code Hooks

将下面示例中的 `C:\\path\\to\\agent-island` 换成实际仓库路径，并合并到自己的 Claude Code `settings.json`。不要覆盖已有 Hooks。

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "node C:\\path\\to\\agent-island\\scripts\\adapters\\claude-hook.mjs" }] }
    ],
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "node C:\\path\\to\\agent-island\\scripts\\adapters\\claude-hook.mjs" }] }
    ],
    "Notification": [
      { "hooks": [{ "type": "command", "command": "node C:\\path\\to\\agent-island\\scripts\\adapters\\claude-hook.mjs" }] }
    ],
    "PermissionRequest": [
      { "hooks": [{ "type": "command", "command": "node C:\\path\\to\\agent-island\\scripts\\adapters\\claude-hook.mjs" }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "node C:\\path\\to\\agent-island\\scripts\\adapters\\claude-hook.mjs" }] }
    ],
    "SubagentStop": [
      { "hooks": [{ "type": "command", "command": "node C:\\path\\to\\agent-island\\scripts\\adapters\\claude-hook.mjs" }] }
    ],
    "SessionEnd": [
      { "hooks": [{ "type": "command", "command": "node C:\\path\\to\\agent-island\\scripts\\adapters\\claude-hook.mjs" }] }
    ]
  }
}
```

映射说明：

| Claude Hook | Agent Island |
|---|---|
| SessionStart / UserPromptSubmit | 运行中 |
| Notification | 等待回答；明确包含权限语义时为等待审批 |
| PermissionRequest | 等待审批 |
| Stop | 已完成 |
| SubagentStop | 运行中，主任务不被误判为完成 |
| SessionEnd | 状态未知／会话结束 |

Claude Hooks 会执行本地命令。审查配置和脚本来源，不要安装来路不明的 Hook。

## Codex CLI notify

在 Codex 的 `config.toml` 中加入或合并：

```toml
notify = ["node", "C:\\path\\to\\agent-island\\scripts\\adapters\\codex-notify.mjs"]
```

当前只处理 `agent-turn-complete`。完成事件包含线程 ID、工作目录和最后一条助手消息时，适配器会将它们用于会话聚合和来源降级。

## 通用命令行事件

```powershell
node scripts/island-event.mjs `
  --agent claude-code `
  --session my-terminal-session `
  --state running `
  --title "正在执行测试" `
  --project-path .
```

完成时：

```powershell
node scripts/island-event.mjs `
  --agent claude-code `
  --session my-terminal-session `
  --state done `
  --title "测试已完成" `
  --summary "全部测试通过" `
  --project-path .
```

等待审批：

```powershell
node scripts/island-event.mjs `
  --agent my-agent `
  --session approval-001 `
  --state waiting_approval `
  --title "等待命令审批" `
  --summary "npm test" `
  --project-path .
```

状态只能使用：

- `waiting_approval`
- `waiting_input`
- `error`
- `done`
- `running`
- `offline`

Windows 默认遍历父进程，寻找 Windows Terminal、VS Code、Cursor 等来源。也可显式传入：

```text
--pid 1234
--window-title "我的项目 - Windows Terminal"
--deeplink "vscode://file/D:/projects/agent-island"
--no-auto-source
```

允许的深链协议：`vscode:`、`vscode-insiders:`、`cursor:`、`zed:`。

## 原始 HTTP API

地址：`POST http://127.0.0.1:47831/v1/events`  
认证：`Authorization: Bearer <本机令牌>`  
请求体上限：64 KiB。

```json
{
  "event_id": "01JEXAMPLEEVENT",
  "agent": "my-agent",
  "session_id": "research-001",
  "state": "waiting_input",
  "occurred_at": "2026-12-06T10:00:00+08:00",
  "title": "需要选择研究方向",
  "summary": "继续调查竞品，还是开始整理报告？",
  "project": {
    "name": "agent-island",
    "path": "D:\\projects\\agent-island"
  },
  "source": {
    "kind": "windows-terminal",
    "process_id": 1234,
    "window_title": "agent-island"
  }
}
```

响应包含 `accepted`、`duplicate` 或 `stale`。事件 ID 用于去重；旧于当前会话时间的事件不会回滚状态。

健康检查：`GET /health`，同样需要 Bearer 令牌。

## 演示

```powershell
npm run demo
```

演示会更新固定的六个演示会话，重复运行不会无限增加会话数，但会产生新的系统通知。可在岛内开启静音。

## 故障排查

- **找不到令牌**：先启动桌面应用，再运行发送器。
- **端口被占用**：关闭占用 `47831` 的进程；当前版本需保持发送器与配置文件端口一致。
- **点击没有回到终端**：提供正确的 `process_id`、`window_title` 或 IDE 深链；否则至少提供 `project.path` 作为降级。
- **没有看到运行状态**：Codex 当前只上报完成；其他 Agent 需发送 running 事件。
- **杀毒或 SmartScreen 提示**：当前便携包未购买代码签名证书，可从源码执行 `npm run package` 自行构建。

## v0.3.0 Webhook 预设接入

地址：`POST http://127.0.0.1:47831/v1/adapters/:source`，`source` 取 `claude-code`、`codex`、`openclaw` 或 `generic`。
认证与请求体上限同 `POST /v1/events`（Bearer 本机令牌，64 KiB）。

请求体可以直接使用对应 Agent 的原始事件 JSON，无需先转换成灵动岛协议：

```bash
# Claude Code hook 原始 JSON
curl -sS -X POST "http://127.0.0.1:47831/v1/adapters/claude-code" \
  -H "Authorization: Bearer <本机令牌>" -H "Content-Type: application/json" \
  -d '{"hook_event_name":"Stop","session_id":"demo-01"}'

# Codex notify 原始 JSON
curl -sS -X POST "http://127.0.0.1:47831/v1/adapters/codex" \
  -H "Authorization: Bearer <本机令牌>" -H "Content-Type: application/json" \
  -d '{"type":"agent-turn-complete","thread-id":"demo-02","turn-id":"turn-01"}'
```

## v0.3.0 JSONL 事件流接入

让任何能追加写 JSONL 的 Agent 把事件写进一个文件，每行一个 JSON 对象（灵动岛原生协议，或 `AGENT_ISLAND_JSONL_SOURCE` 指定预设的原始格式）：

```json
{"event_id":"log-001","agent":"my-agent","session_id":"job-1","state":"running","occurred_at":"2026-12-22T10:00:00+08:00","title":"正在执行"}
```

启动桌面应用前设置 `AGENT_ISLAND_JSONL=<文件路径>` 即可开始增量监听。文件被截断或轮转时会自动从头读取新文件；坏行会被隔离并计入 `rejectedEvents`，不影响后续行。

查看适配器指标：`GET /v1/adapters` 或 `GET /v1/stats` 的 `adapters` 字段。

## v0.4.0 主进程通知桥接开关

默认情况下，桌面应用沿用 Electron 原生通知。如需在主进程启用 `NotificationBridge`（跨平台无 shell 命令构建 + `/v1/stats` 桥接计数），启动前设置环境变量：

```powershell
# 启用真实通知桥接
$env:AGENT_ISLAND_NOTIFY_BRIDGE = "1"
npm run dev

# 仅演练模式（构建命令并计入 dryRun，不真正执行系统命令）
$env:AGENT_ISLAND_NOTIFY_BRIDGE = "dry-run"
# 或者：
$env:AGENT_ISLAND_NOTIFY_BRIDGE = "1"
$env:AGENT_ISLAND_NOTIFY_BRIDGE_DRY_RUN = "1"
```

桥接通知严格受当前三档焦点模式（`all` / `critical_only` / `dnd`）与 15 秒单会话冷却约束（升级至紧急态时允许立即提醒）。通过 `GET /v1/stats` 可读取 `notification_bridge`：

```json
{
  "notification_bridge": {
    "enabled": true,
    "sent": 3,
    "suppressed": 2,
    "dryRun": 0
  }
}
```

## v0.4.0 真实 CLI 接入脚手架

### 1. Claude Code Hook 适配器（HTTP / JSONL 双模式）

`scripts/adapters/claude-hook.mjs` 零外部依赖，从标准输入读取原始 Hook JSON（上限 64 KiB，拒绝 `__proto__` / `prototype` / `constructor`）：

```bash
# 默认：直投 POST http://127.0.0.1:<port>/v1/adapters/claude-code
echo '{"hook_event_name":"PermissionRequest","session_id":"demo-01","tool_name":"Bash"}' | \
  node scripts/adapters/claude-hook.mjs

# 指定端口/令牌，或改为追加到 JSONL 文件（配合 AGENT_ISLAND_JSONL_SOURCE=claude-code）
echo '{"hook_event_name":"Stop","session_id":"demo-01"}' | \
  node scripts/adapters/claude-hook.mjs --jsonl ./claude-events.jsonl
```

### 2. 通用 / 豆包 CLI 生命周期包装器

`scripts/adapters/cli-wrapper.mjs` 使用 `shell: false` 拉起子进程，不拼接 shell 字符串，保留子进程原始退出码；启动自动上报 `session_start`，退出码 0 上报 `completed`，非 0 / 信号终止 / 启动失败上报 `error`：

```bash
# HTTP 投递至 POST /v1/adapters/generic
node scripts/adapters/cli-wrapper.mjs \
  --agent doubao-cli \
  --session task-001 \
  --title "豆包 CLI 任务" \
  -- <command> [args...]

# JSONL 投递模式（适合离线/异步采集）
node scripts/adapters/cli-wrapper.mjs \
  --agent doubao-cli \
  --session task-001 \
  --jsonl ./generic-events.jsonl \
  -- <command> [args...]
```
