# Agent Island

多个 Agent，一个待处理队列。

Agent Island 是一款本地优先的 Windows 桌面“灵动岛”：聚合 Claude Code、Codex 和任意脚本 Agent 的状态，把等待审批、等待回答和报错排在最前，并尽可能一键回到来源终端、IDE 或项目目录。

![Agent Island 界面示意](docs/assets/preview.svg)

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
任意 Agent / SDK ──┘                         ├→ Windows 通知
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
