# ADR 0001：MVP 使用 Electron，而不是等待 Tauri 工具链

日期：2026-12-06

## 决策

首个 Windows 可运行版本使用 Electron、Node.js、React 和 TypeScript。

## 原因

最初方案推荐 Tauri 2，但当前开发机没有 Rust 和 MSVC C++ 构建工具。首个版本的目标是尽快验证“多 Agent 状态聚合、必要提醒和回到现场”，而不是先得到最小安装包。

Electron 在当前 Node.js 环境中即可完成：

- 透明、无边框、置顶桌面窗口；
- 仅监听本机的事件服务；
- Windows 原生通知；
- 会话持久化；
- 可移植 Windows 安装包。

不引入原生 Node 模块，保留后续替换桌面壳的可能。

## 保留的边界

统一事件协议、状态机和适配器不依赖 React UI。后续可以将状态核心迁移到 Rust/Tauri，而不改变 Agent 接入协议。

## 代价

安装包和内存占用会高于 Tauri。这是有意接受的 MVP 代价，不作为长期架构承诺。
