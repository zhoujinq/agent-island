# 把 Agent 接入 Agent Island

先启动桌面版。它在当前用户数据目录创建 `config.json`，其中包含随机令牌和默认端口 `47831`；会话写入同目录的 `sessions.json`。Windows 的默认路径是：

```text
%APPDATA%\agent-island\config.json
%APPDATA%\agent-island\sessions.json
```

不要删除、分享或提交配置文件中的令牌。

## 1. 任意命令行或脚本 Agent

从项目目录执行：

```powershell
node scripts/island-event.mjs --agent my-agent --session task-001 --state running --title "正在整理报告" --project-path .

node scripts/island-event.mjs --agent my-agent --session task-001 --state waiting_input --title "需要你选择发布渠道" --summary "GitHub Release 还是项目目录？" --project-path .

node scripts/island-event.mjs --agent my-agent --session task-001 --state done --title "报告已完成" --project-path .
```

同一个 `--session` 的后续状态会更新同一张卡片。Windows 下脚本会尝试遍历父进程，自动找到 Windows Terminal、VS Code、Cursor 等来源窗口；可显式补充 `--pid`、`--window-title` 或 `--deeplink`。

事件发送器也支持 `--health`、`--config` 和 `--no-auto-source`。其他语言可以直接调用本机接口，见 README 的事件协议。

## 2. Claude Code Hooks

Agent Island 提供 `scripts/adapters/claude-hook.mjs`，它从标准输入读取 Claude Code 的 JSON，并映射以下事件：

- `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse` → 运行中。
- `PermissionRequest` → 等待审批。
- `Notification` → 根据消息内容映射为等待审批或等待回答。
- `Stop` → 本轮完成。
- `SubagentStop` → 主会话仍为运行中，不会误报整个任务完成。
- `SessionEnd` → 状态未知。

以下配置仅为当前 MVP 的接入示例，不是经过所有 Claude Code 版本验证的完整配置。先备份已有 `~/.claude/settings.json`，合并 Hooks，不要覆盖其他已有配置。请把 `ROOT` 换成你的 Agent Island 仓库绝对路径，并使用正斜杠：

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "node ROOT/scripts/adapters/claude-hook.mjs", "async": true, "timeout": 10 }] }
    ],
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "node ROOT/scripts/adapters/claude-hook.mjs", "async": true, "timeout": 10 }] }
    ],
    "Notification": [
      { "matcher": "*", "hooks": [{ "type": "command", "command": "node ROOT/scripts/adapters/claude-hook.mjs", "async": true, "timeout": 10 }] }
    ],
    "PermissionRequest": [
      { "matcher": "*", "hooks": [{ "type": "command", "command": "node ROOT/scripts/adapters/claude-hook.mjs", "async": true, "timeout": 10 }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "node ROOT/scripts/adapters/claude-hook.mjs", "async": true, "timeout": 10 }] }
    ],
    "SubagentStop": [
      { "hooks": [{ "type": "command", "command": "node ROOT/scripts/adapters/claude-hook.mjs", "async": true, "timeout": 10 }] }
    ],
    "SessionEnd": [
      { "hooks": [{ "type": "command", "command": "node ROOT/scripts/adapters/claude-hook.mjs", "async": true, "timeout": 10 }] }
    ]
  }
}
```

在接入真实任务前，先在一个无风险测试项目中验证 Hook 版本、字段和返回行为。不同版本的配置格式可能变化，应以你安装的 Claude Code 官方文档为准。

## 3. Codex CLI 完成通知

当前 MVP 只接入 Codex `agent-turn-complete` 完成通知，不宣称覆盖所有 Codex 审批状态。将以下内容合并进 `~/.codex/config.toml`，把路径替换成实际绝对路径：

```toml
notify = ["node", "D:/projects/agent-island/scripts/adapters/codex-notify.mjs"]
```

适配器只处理 Codex 传入的 `agent-turn-complete` JSON，其他通知类型会安全退出。重启 Codex 后，在一个测试任务中验证。

## 4. 演示与排错

```powershell
# 检查本机服务
node scripts/island-event.mjs --health

# 向已运行的桌面版发送一组演示会话
npm run demo
```

如果连接失败，先确认桌面版仍在系统托盘运行，再检查 `config.json` 的端口是否被其他程序占用。事件服务仅监听 `127.0.0.1`；不要把端口映射到局域网或公网。

适配器不会向 Agent 返回审批结果，也不会代替你批准命令。所有权限决定仍回到原 Agent 窗口完成。
