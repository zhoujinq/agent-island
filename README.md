# Agent Island

多个 Agent，一个待处理队列。

Agent Island 是一款本地优先的 Windows 桌面“灵动岛”：聚合 Claude Code、Codex 和任意脚本 Agent 的状态，把等待审批、等待回答和报错排在最前，并尽可能一键回到来源终端、IDE 或项目目录。

![Agent Island 界面示意](docs/assets/preview.svg)

## v0.5.0 新增能力：Windows 11 窗口版 5 路只读本地状态观察器

面向 Windows 11 桌面端多 Agent 并行使用场景，无需修改任何原 Agent 配置文件，启动即自动只读观察 5 个桌面窗口 Agent 的任务状态，并在任务做完后优雅弹窗提醒：

- **5 路桌面 Agent 零侵入只读接入（`Win11AgentObserver`）**：
  - **Codex**：只读 `%USERPROFILE%\.codex\thread_history_1.sqlite` 的 `thread_turns.status`，不修改 `config.toml` 的 `notify`（避免顶掉已有 `codex-computer-use.exe`）。
  - **WorkBuddy**：只读 `%USERPROFILE%\.workbuddy\workbuddy.db` 的 `sessions.status`。
  - **Antigravity**：只读 `%USERPROFILE%\.gemini\antigravity\conversation_summaries.db`，严格过滤主会话（`nesting_depth = 0` 且无父会话），监测从运行态跃迁到 `CASCADE_RUN_STATUS_IDLE`。
  - **豆包工作**：增量尾读 `%LOCALAPPDATA%\DoubaoWork\User Data\sdk_storage\log\saman_frontend_*.log`（自动跟随按天切分的新文件），识别 `["agent-finished"]`（`agent_type=main_agent`、`source=ws`、`status=dispatched`），忽略 `http-api` 历史加载。
  - **Grok Bot**：只读 `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db` 中 `electron.app.Grok Bot` 的新增通知，仅在内存中分类（审批请求 → `waiting_approval`，普通完成 → `done`），绝不在事件或日志中保留私人聊天正文。
- **启动基线水位线防刷屏**：首轮轮询只记录历史基线（已有完成记录 / 通知最大 ID / 日志当前 EOF），绝不把启动前的旧任务弹出来刷屏。
- **优雅完成提示文案**：完成通知统一采用「`<Agent 名> 做完了`」与「`<Agent 名> 有一个任务做完了，得空的话可以去看一下`」。
- **零原生模块编译依赖**：优先动态使用 Node 内置 `node:sqlite`，不可用时自动降级为只读 Python `sqlite3` 子进程（`file:<path>?mode=ro`），兼容 `npmRebuild: false` 的 Windows 便携包构建。
- **可观测性与开关**：Windows 上默认自动开启（可通过 `AGENT_ISLAND_WIN11_OBSERVER=0` 关闭，`AGENT_ISLAND_WIN11_POLL_MS` 调整 500–10000ms 轮询间隔），并在 `GET /v1/stats` 的 `win11_observer` 字段暴露各路健康状态与事件计数。
- **后续路线图**：命令行任务完成通知已记录在 [docs/roadmap.md](docs/roadmap.md)，待窗口版打磨稳定后补齐。

## v0.4.0 新增能力：主进程通知桥接与真实 CLI 闭环

- **主进程 `NotificationBridge` 集成（显式开关）**：Electron 主进程通知派发通过 `MainNotificationDispatcher` 接入跨平台 `NotificationBridge`（默认关闭，不改变原有 Electron 原生通知与无副作用测试）。开启后严格联动三档焦点模式（`all` / `critical_only` / `dnd`）与 15 秒单会话冷却（紧急态升级可穿透冷却），底层使用 `execFile(..., { shell: false })` 防止命令注入，并在 `GET /v1/stats` 的 `notification_bridge` 字段中实时暴露 `enabled` / `sent` / `suppressed` / `dryRun` 计数：

  ```powershell
  # 开启真实跨平台通知桥接（Windows PowerShell Toast / macOS osascript / Linux notify-send）
  $env:AGENT_ISLAND_NOTIFY_BRIDGE = "1"
  # 仅做命令构建与计数演练，不真正弹窗：
  # $env:AGENT_ISLAND_NOTIFY_BRIDGE = "dry-run"
  npm run dev
  ```

- **Claude Code Hook 适配器升级（`scripts/adapters/claude-hook.mjs`）**：零外部依赖、防原型污染（拒绝 `__proto__` / `prototype` / `constructor`）、限流 64 KiB。读取 stdin 原始 Hook JSON 后可直接投递到 `POST /v1/adapters/claude-code`，或通过 `--jsonl <路径>` 追加写入 JSONL 文件交由 `JsonlWatcherAdapter` 增量消费。

- **通用 / 豆包 CLI 生命周期包装器（`scripts/adapters/cli-wrapper.mjs`）**：使用 `spawn(cmd, args, { shell: false })` 安全拉起任意本地 CLI 命令并保留子进程原始退出码；自动在启动时发送 `session_start`（running）、退出码为 0 时发送 `completed`（done）、非 0 或异常时发送 `error`（error），同样支持 HTTP（`POST /v1/adapters/generic`）与 `--jsonl` 双模式：

  ```bash
  node scripts/adapters/cli-wrapper.mjs \
    --agent doubao-cli \
    --session batch-001 \
    --title "执行批量整理任务" \
    -- node your-script.mjs --arg value
  ```

## v0.3.0 新增能力：从模拟器到真实多 Agent 接入

- **JSONL 事件流适配器 `JsonlWatcherAdapter`**：增量读取本地 `.jsonl` 事件文件，只消费新增字节；自动识别文件截断与轮转（inode 变化）并从头重读；跨读取缓存半行、正确拼接被截断的多字节字符；超长行直接丢弃并在下一个换行处重新同步；坏 JSON、非法事件与原型污染键逐行隔离并计数，不会中断监听。通过环境变量启用：

  ```powershell
  $env:AGENT_ISLAND_JSONL = "D:\agent-logs\events.jsonl"
  $env:AGENT_ISLAND_JSONL_SOURCE = "generic"   # 可选：claude-code | codex | openclaw | generic（默认）
  npm run dev
  ```

- **Webhook 接入 `POST /v1/adapters/:source`**：与原有接口一样只监听 `127.0.0.1` 并要求 Bearer 令牌。内置 4 套映射预设，先归一为标准生命周期态 `session_start` / `tool_running` / `needs_attention` / `completed` / `error` / `session_end`，再映射到灵动岛六态：

  | source | 识别字段 | 映射示例 |
  |---|---|---|
  | `claude-code` | `hook_event_name` | PermissionRequest → 等待审批；Notification → 等待回答（含权限语义时为等待审批）；Stop → 已完成；SubagentStop → 运行中；SessionEnd → 离线 |
  | `codex` | `type` | agent-turn-complete → 已完成；approval 类 → 等待审批；failed/error → 报错 |
  | `openclaw` | `event` / `type` | session.start、tool.exec、approval.required、waiting、run.completed、run.error、session.end |
  | `generic` | 原生协议事件，或 `kind` / `event` / `type` | 原生事件严格校验；`needs_attention`、`waiting_approval`、`completed` 等别名 |

  返回码：`200` 已接收（含 `canonical` 与归一后的 `event`）、`202` 未识别的厂商事件已忽略、`400` 结构化诊断、`404` 未知 source、`413` 超过 64 KiB。

  ```bash
  curl -sS -X POST "http://127.0.0.1:47831/v1/adapters/claude-code" \
    -H "Authorization: Bearer <本机令牌>" \
    -H "Content-Type: application/json" \
    -d '{"hook_event_name":"PermissionRequest","session_id":"demo-01","tool_name":"Bash"}'
  ```

- **严格协议校验器**：检查字段类型、状态与来源枚举、长度边界、控制字符、严格 ISO-8601 时间戳（必须带时区、日期真实、不早于 2000 年、不超过未来 24 小时），并拒绝任意层级的 `__proto__` / `prototype` / `constructor`。坏事件一次返回全部问题：

  ```json
  {
    "ok": false,
    "source": "generic",
    "error": "Event failed protocol validation (2 issues)",
    "issues": [
      { "path": "state", "code": "enum", "message": "state must be one of ..." },
      { "path": "occurred_at", "code": "invalid_timestamp", "message": "occurred_at must be an ISO-8601 date-time with timezone" }
    ]
  }
  ```

- **可观测指标**：`GET /v1/adapters` 与 `GET /v1/stats` 新增 `adapters` 字段，包含 `rejectedEvents`、`ignoredEvents`、`adapterAcceptedEvents`、JSONL 行数／坏行／轮转／截断计数，以及通知派发与抑制计数。

- **跨平台桌面通知桥接 `NotificationBridge`**：复用三档提醒模式（全部／仅紧急／勿扰）与 15 秒会话级冷却来决定是否通知；为 macOS（`osascript`）、Linux（`notify-send`）、Windows（PowerShell Toast）生成命令。外部文本只通过 argv 或环境变量传入，绝不拼进脚本；命令始终不经 shell 执行；默认 dry-run，transport 可插拔，测试零副作用。

- **网页「接入适配器与协议检查器」**：在浏览器演示模式（`npm run dev:web`）展开灵动岛即可看到。可切换 4 种 Agent 预设、一键载入样本或粘贴自己的 JSON，查看映射出的标准态、灵动岛状态与全部校验问题，并复制对应的 curl 接入命令。全程本地计算，零外部依赖。

## v0.2.0 新增能力

- **三档专注提醒模式**：在顶部工具栏或托盘菜单一键切换 **全部提醒** / **仅紧急（专注模式，仅放行审批与报错）** / **勿扰**，并附带 15 秒会话级防抖冷却（高优先级紧急升级可自动突破冷却）。
- **单会话稍后处理（Snooze）与置顶**：支持对非紧急待处理项一键「稍后 15m」移入安静分区；到期或收到更高优先级事件（如从提问升级为命令审批）时自动唤醒；支持置顶关键会话。
- **会话状态迁移时间线**：每个会话保留最近 20 条状态流转轨迹，可在行内展开查看完整上下游变化，并在重启后恢复（兼容 v1 存档自动迁移）。
- **工作流可观测指标与本地只读查询接口**：持久化统计响应等待时长（均时/最长）与「回到现场」跳回成功率；本地鉴权接口新增 `GET /v1/sessions` 与 `GET /v1/stats`，CLI 新增 `npm run event -- --status` 与 `npm run event -- --stats`。
- **键盘优先值班操作与网页实时模拟器**：展开队列后支持 `j/k`（或方向键）选择、`Enter` 回到现场、`s` 稍后 15m/恢复、`p` 置顶、`d` 忽略、`m` 切换提醒模式、`/` 按 Agent 或项目名过滤；浏览器演示模式（`npm run dev:web`）内置多 Agent 实时事件流模拟台。

## v0.1.0 已实现

- 透明、无边框、置顶、可拖动的 Windows 桌面岛。
- 折叠状态：运行数、待处理数、最久等待时长。
- 展开状态：按审批／报错／提问／完成／运行排序的值班队列。
- 六种标准状态，事件去重、乱序保护、会话隔离和重启恢复。
- 仅监听 `127.0.0.1` 的本地事件服务，Bearer 令牌认证，不开放 CORS。
- Claude Code Hooks 适配器和 Codex `notify` 适配器。
- 通用命令行发送器，任意语言都能通过 HTTP JSON 接入。
- Windows 原生通知、静音、托盘驻留、清除已结束会话。
- 来源进程／窗口标题聚焦；失败时依次尝试受允许的 IDE 深链或项目目录。
- 状态机、协议、服务器和视图模型自动化测试。
- Electron 生产构建和 Windows 便携包配置。

**当前版本不直接批准命令。**“等待审批”的按钮是“回到现场”，请在原 Agent 中审查后再操作。

## 快速开始

要求：Windows 10／11、Node.js 22 或更高版本。

```powershell
git clone https://github.com/zhoujinq/agent-island.git
cd agent-island
npm install
npm run dev
```

再打开一个 PowerShell，在项目目录运行：

```powershell
npm run demo
```

展开桌面顶部的 Agent Island，即可看到 6 个演示会话。

### 生产构建

```powershell
npm run build
npm run package
```

便携包输出到 `release/`。当前没有商业代码签名，Windows SmartScreen 可能提示未知发布者；源码和构建流程均公开，可自行核验后构建。

## 真实 Agent 接入

详细配置见 [docs/integrations.md](docs/integrations.md)。

### Claude Code

将 Hooks 指向：

```text
node scripts/adapters/claude-hook.mjs
```

适配器接收 Claude 的标准输入 JSON，映射 SessionStart、UserPromptSubmit、Notification、PermissionRequest、Stop、SubagentStop 和 SessionEnd。子 Agent 停止不会被误报成整个主任务完成。

### Codex CLI

在 Codex `config.toml` 中配置：

```toml
notify = ["node", "C:\\path\\to\\agent-island\\scripts\\adapters\\codex-notify.mjs"]
```

当前 Codex 适配器只把官方 `agent-turn-complete` 映射为“已完成”，没有宣称覆盖 Codex 的全部审批状态。

### 任意 Agent

先启动桌面应用，再运行：

```powershell
npm run event -- `
  --agent my-agent `
  --session research-001 `
  --state waiting_input `
  --title "需要你确认研究方向" `
  --summary "继续深挖竞品，还是开始整理报告？" `
  --project-path .
```

健康检查与队列/指标查询：

```powershell
npm run event -- --health
npm run event -- --status   # 查看当前实时队列（GET /v1/sessions）
npm run event -- --stats    # 查看响应等待时长与跳回成功率（GET /v1/stats）
```

发送器默认读取应用生成的本机 `config.json`，不会把令牌打印到终端。

## 工作方式

```text
Claude Code Hooks ─┐
Codex notify ──────┼→ 适配器 → 本地事件服务 → 状态机 → 桌面岛
任意 Agent / SDK ──┤
本地 JSONL 事件流 ─┤
Webhook 预设 ──────┘                         ├→ Windows 通知
                                             └→ 来源窗口／IDE／项目目录
```

状态只保存在当前用户的应用数据目录：

- `config.json`：本地端口和随机令牌；
- `sessions.json`：会话状态与最近事件 ID。

没有账号、云端中继、遥测或远程审批通道。

## 已验证边界

- Windows Terminal 和 IDE 自动定位依赖父进程链；无法识别时会使用窗口标题或项目路径降级。
- 窗口标题可能变化，其他应用也可能阻止 Windows 前台聚焦，因此“回到现场”不是操作系统级保证。
- 打包版本未签名，不包含自动更新。
- macOS／Linux 尚未交付；事件协议与平台接口已分离，但不在本版支持声明中。
- 长期运行 Agent 应由适配器发送真实状态；应用不会仅凭“很久没消息”就猜测任务完成。

## 开发

```powershell
npm run dev        # 桌面开发模式
npm run dev:web    # 浏览器演示模式，不控制本机窗口
npm run typecheck  # TypeScript 严格检查
npm test           # Vitest 自动化测试
npm run build      # 完整校验与生产构建
```

设计原则见 [docs/design.md](docs/design.md)，桌面壳决策见 [ADR 0001](docs/adr/0001-electron-for-mvp.md)。

## 下一步

1. 在真实工作流中记录漏看率、发现等待时长和跳回成功率。
2. 增加更多官方协议适配器，优先评估 ACP。
3. 只有在安全测试完成后，才考虑本地审批动作。
4. 个人版持续可用后，再评估 macOS／Linux，而不是一次铺三端。

## 致谢与许可证

产品方向参考了 Coucou、CodeIsland、Codex Pacer、fly-island、浮屿 Fuyu、AgentsRoom 和 cmux 等前人探索。本仓库当前实现为独立编写，没有复制这些项目的源代码或视觉素材；不同仓库的许可证并不相同，后续复用任何代码前必须逐项核查。

本项目使用 [MIT License](LICENSE)。
