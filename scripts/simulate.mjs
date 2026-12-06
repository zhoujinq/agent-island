#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { detectWindowsSource, sendEvent } from './island-event.mjs';

const now = Date.now();
const ago = (milliseconds) => new Date(now - milliseconds).toISOString();
const source = detectWindowsSource() ?? { kind: 'unknown', workspace: process.cwd() };
const project = { name: 'agent-island', path: process.cwd() };

const events = [
  {
    agent: 'claude-code', session_id: 'demo-claude', state: 'waiting_approval',
    occurred_at: ago(7 * 60_000 + 32_000), title: '等待命令审批', summary: 'npm test', project, source,
  },
  {
    agent: 'codex', session_id: 'demo-codex', state: 'waiting_input',
    occurred_at: ago(2 * 60_000 + 8_000), title: '需要你选择兼容方案',
    summary: '保留旧事件字段，还是直接升级到 v1？', project: { name: 'website-redesign', path: process.cwd() }, source,
  },
  {
    agent: 'gemini-cli', session_id: 'demo-gemini', state: 'error',
    occurred_at: ago(48_000), title: '测试运行失败', summary: '3 个状态迁移测试未通过，需要检查。',
    project: { name: 'event-protocol', path: process.cwd() }, source,
  },
  {
    agent: 'opencode', session_id: 'demo-opencode', state: 'running',
    occurred_at: ago(35_000), title: '正在整理发布说明', summary: '检查变更并生成 v0.1.0 发布草稿。', project, source,
  },
  {
    agent: 'doubao-work', session_id: 'demo-doubao', state: 'running',
    occurred_at: ago(18_000), title: '正在汇总竞品信息', project: { name: '市场调查', path: process.cwd() }, source,
  },
  {
    agent: 'workbuddy', session_id: 'demo-workbuddy', state: 'done',
    occurred_at: ago(11 * 60_000), title: '周报初稿已完成', summary: '已保存到项目目录。',
    project: { name: 'AI 化商机周报', path: process.cwd() }, source,
  },
];

for (const event of events) {
  const result = await sendEvent({ event_id: `demo:${randomUUID()}`, ...event });
  console.log(`${event.agent}: ${result.state}`);
}
console.log('已发送 6 个演示会话。展开 Agent Island 查看值班队列。');
