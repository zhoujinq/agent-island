import { describe, expect, it } from 'vitest';
import { formatAgentName, formatDuration, getLongestWait, getSnapshotCounts, sortSessions } from '../shared/view';
import { createDemoSnapshot } from '../shared/demo';
import type { SessionRecord } from '../shared/types';

const now = Date.parse('2026-12-06T02:00:00.000Z');
const session = (overrides: Partial<SessionRecord>): SessionRecord => ({
  eventId: 'event', agent: 'codex', sessionId: Math.random().toString(), state: 'running',
  occurredAt: new Date(now).toISOString(), title: '任务', receivedAt: now, updatedAt: now, dismissed: false,
  ...overrides,
});

describe('island view model', () => {
  it('orders all six states by priority, oldest-first for attention, newest-first otherwise, without mutating input', () => {
    const input = [
      session({ sessionId: 'offline', state: 'offline', updatedAt: now }),
      session({ sessionId: 'run-old', state: 'running', updatedAt: now - 5000 }),
      session({ sessionId: 'run-new', state: 'running', updatedAt: now - 1000 }),
      session({ sessionId: 'done', state: 'done', updatedAt: now }),
      session({ sessionId: 'new-input', state: 'waiting_input', occurredAt: new Date(now - 1000).toISOString() }),
      session({ sessionId: 'old-input', state: 'waiting_input', occurredAt: new Date(now - 5000).toISOString() }),
      session({ sessionId: 'error', state: 'error', occurredAt: new Date(now - 2000).toISOString() }),
      session({ sessionId: 'approval', state: 'waiting_approval', occurredAt: new Date(now - 500).toISOString() }),
    ];
    const originalOrder = input.map((item) => item.sessionId);
    const sorted = sortSessions(input);
    expect(sorted.map((item) => item.sessionId)).toEqual([
      'approval', 'error', 'old-input', 'new-input', 'done', 'run-new', 'run-old', 'offline',
    ]);
    expect(input.map((item) => item.sessionId)).toEqual(originalOrder);
  });

  it('calculates counts and the longest wait including edge cases', () => {
    const snapshot = createDemoSnapshot(now);
    expect(getSnapshotCounts(snapshot)).toEqual({ running: 2, attention: 3, done: 1 });
    expect(getLongestWait(snapshot.sessions, now)).toBe(7 * 60_000 + 32_000);
    expect(getLongestWait([session({ state: 'running' }), session({ state: 'done' })], now)).toBeNull();
    expect(getLongestWait([session({ state: 'error', occurredAt: new Date(now + 60_000).toISOString() })], now)).toBe(0);
  });

  it('formats short, long, negative, and non-finite durations with stable widths', () => {
    expect(formatDuration(452_000)).toBe('07:32');
    expect(formatDuration(3_723_000)).toBe('01:02:03');
    expect(formatDuration(-1)).toBe('00:00');
    expect(formatDuration(Number.NaN)).toBe('00:00');
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('00:00');
  });

  it('maps known agent identifiers and passes unknown ones through', () => {
    expect(formatAgentName('claude-code')).toBe('Claude Code');
    expect(formatAgentName('doubao-work')).toBe('豆包工作');
    expect(formatAgentName('custom-agent')).toBe('custom-agent');
  });
});
