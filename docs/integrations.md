# Agent 接入指南

Agent Island 启动后会生成本机配置。默认位置：

- Windows：`%APPDATA%\agent-island\config.json`
- 开发或测试可用环境变量 `AGENT_ISLAND_DATA_DIR` 指定其他目录。

配置文件包含随机令牌。不要把令牌提交到 Git、发到群聊或写入公开日志。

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
