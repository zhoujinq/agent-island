# ADR 0001：MVP 使用 Electron

- 状态：已接受
- 日期：2026-12-06

## 背景

需要一个透明、无边框、置顶并带系统托盘的桌面 MVP，同时在本机接收多个 Agent 的事件。目标首先是在 Windows 上交付可以运行和验证的产品，而不是只交付架构图。

最初评估 Tauri 2 + Rust。当前 Windows 构建环境没有可用的 Rust 默认工具链和 Microsoft C++ Build Tools，安装工具链没有在本次迭代内形成可重复构建环境。

## 决定

v0.1 使用 Electron、Node.js、React 和 TypeScript。共享事件类型和状态排序保持独立；适配器使用普通 Node.js 脚本，不强依赖 Electron API。

## 结果

- 可以利用现有 Node.js 环境完成真实桌面应用、自动化测试和 Windows 便携构建。
- 接受安装包体积和常驻内存高于 Tauri 的代价。
- 不在同一轮里同时承担新工具链安装、桌面开发和跨 Agent 接入三种风险。
- 如果后续用户实测资源占用不可接受，可以新增 ADR，评估 Tauri 壳复用事件协议和 React 前端；这不是 v0.1 的隐含承诺。
