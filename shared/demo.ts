import type { AgentEvent, SessionRecord } from './types';

export function createDemoEvents(now = Date.now()): AgentEvent[] {
  const ago = (milliseconds: number) => new Date(now - milliseconds).toISOString();
  const project = { name: 'agent-island', path: 'D:\\projects\\agent-island' };

  return [
    {
      eventId: 'demo-claude-approval',
      agent: 'claude-code',
      sessionId: 'demo-claude',
      state: 'waiting_approval',
      occurredAt: ago(7 * 60_000 + 32_000),
      title: '等待命令审批',
      summary: 'npm test',
      project,
      source: { kind: 'windows-terminal', windowTitle: 'Agent Island - Claude Code' },
    },
    {
      eventId: 'demo-codex-input',
      agent: 'codex',
      sessionId: 'demo-codex',
      state: 'waiting_input',
      occurredAt: ago(2 * 60_000 + 8_000),
      title: '需要你选择兼容方案',
      summary: '保留旧事件字段，还是直接升级到 v1？',
      project: { name: 'website-redesign', path: 'D:\\projects\\website-redesign' },
    },
    {
      eventId: 'demo-gemini-error',
      agent: 'gemini-cli',
      sessionId: 'demo-gemini',
      state: 'error',
      occurredAt: ago(48_000),
      title: '测试运行失败',
      summary: '3 个状态迁移测试未通过，需要检查。',
      project: { name: 'event-protocol', path: 'D:\\projects\\event-protocol' },
    },
    {
      eventId: 'demo-opencode-running',
      agent: 'opencode',
      sessionId: 'demo-opencode',
      state: 'running',
      occurredAt: ago(35_000),
      title: '正在整理发布说明',
      summary: '检查变更并生成 v0.1.0 发布草稿。',
      project,
    },
    {
      eventId: 'demo-doubao-running',
      agent: 'doubao-work',
      sessionId: 'demo-doubao',
      state: 'running',
      occurredAt: ago(18_000),
      title: '正在汇总竞品信息',
      project: { name: '市场调查' },
    },
    {
      eventId: 'demo-workbuddy-done',
      agent: 'workbuddy',
      sessionId: 'demo-workbuddy',
      state: 'done',
      occurredAt: ago(11 * 60_000),
      title: '周报初稿已完成',
      summary: '已保存到项目目录。',
      project: { name: 'AI 化商机周报' },
    },
  ];
}

export function createDemoSnapshot(now = Date.now()): { sessions: SessionRecord[]; muted: boolean; updatedAt: number } {
  return {
    sessions: createDemoEvents(now).map((event) => ({
      ...event,
      receivedAt: now,
      updatedAt: now,
      dismissed: false,
    })),
    muted: false,
    updatedAt: now,
  };
}
