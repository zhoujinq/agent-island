# Agent Island Roadmap

## 已完成：v0.5.0（Windows 11 桌面窗口版）

- 面向 Windows 11 桌面端、聚焦窗口内运行的 5 个高频桌面 Agent：
  - **Codex**（只读 `thread_history_1.sqlite`，不修改 `config.toml` 的 `notify`）
  - **WorkBuddy**（只读 `workbuddy.db` 的 `sessions` 表）
  - **Antigravity**（只读 `conversation_summaries.db`，过滤主会话 `nesting_depth = 0`）
  - **豆包工作**（增量尾读 `saman_frontend_*.log` 的 `["agent-finished"]` 事件）
  - **Grok Bot**（只读 Windows 通知库 `wpndatabase.db`，按水位线增量分类且不记录私人聊天正文）
- 启动基线水位线防刷屏，仅对启动后的新状态跃迁发出事件。
- 优雅完成提示文案：「`<Agent 名> 做完了` / `<Agent 名> 有一个任务做完了，得空的话可以去看一下`」。
- `GET /v1/stats` 暴露 `win11_observer` 运行健康与分源计数。

## 后续版本规划（待窗口版稳定后补齐）

1. **命令行（CLI）任务完成通知（重点后续需求）**
   - 自动感知终端 / 命令行方式运行的 Agent 与长耗时脚本任务（包括豆包工作 CLI、Codex CLI、Claude Code CLI 等）的运行与结束状态，无需每次手动套包装脚本也能优雅弹出完成提醒。
   - 与桌面窗口会话统一归并和去重，避免同一任务重复弹窗。
2. **窗口一键精准聚焦增强**
   - 点击完成通知或灵动岛条目时，更稳定地拉起对应的 Windows 11 桌面 Agent 窗口。
3. **跨平台客户端扩展**
   - 在 Windows 11 桌面窗口版打磨成熟后，再考虑 macOS / Linux 客户端支持。
