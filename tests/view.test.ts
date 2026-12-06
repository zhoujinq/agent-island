import { describe, expect, it } from 'vitest';
import { formatDuration, getLongestWait, getSnapshotCounts, sortSessions } from '../shared/view';
import { createDemoSnapshot } from '../shared/demo';
import type { SessionRecord } from '../shared/types';

const now = Date.parse('2026-12-06T02:00:00.000Z');
const session = (overrides: Partial<SessionRecord>): SessionRecord => ({
  eventId: 'event', agent: 'codex', sessionId: Math.random().toString(), state: 'running',
  occurredAt: new Date(now).toISOString(), title: '任务', receivedAt: now, updatedAt: now, dismissed: false,
  ...overrides,
});

describe('island view model', () => {
  it('puts attention first and the oldest waiting session ahead of newer ones', () => {
    const sorted = sortSessions([
      session({ sessionId: 'running' }),
      session({ sessionId: 'new-input', state: 'waiting_input', occurredAt: new Date(now - 1000).toISOString() }),
      session({ sessionId: 'old-input', state: 'waiting_input', occurredAt: new Date(now - 5000).toISOString() }),
      session({ sessionId: 'approval', state: 'waiting_approval' }),
    ]);
    expect(sorted.map((item) => item.sessionId)).toEqual(['approval', 'old-input', 'new-input', 'running']);
  });

  it('calculates counts and the longest wait', () => {
    const snapshot = createDemoSnapshot(now);
    expect(getSnapshotCounts(snapshot)).toEqual({ running: 2, attention: 3, done: 1 });
    expect(getLongestWait(snapshot.sessions, now)).toBe(7 * 60_000 + 32_000);
  });

  it('formats short and long durations with stable widths', () => {
    expect(formatDuration(452_000)).toBe('07:32');
    expect(formatDuration(3_723_000)).toBe('01:02:03');
    expect(formatDuration(-1)).toBe('00:00');
  });
});
