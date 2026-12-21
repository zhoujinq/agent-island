import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionStore } from '../electron/core/store';
import { filterSessions, partitionSessions, sortSessions } from '../shared/view';

let now = Date.parse('2026-12-22T06:00:00.000Z');
const ev = (overrides: Record<string, unknown> = {}) => ({
  eventId: `ev-${Math.random().toString(16).slice(2, 8)}`,
  agent: 'claude-code',
  sessionId: 'sess-a',
  state: 'waiting_input',
  occurredAt: new Date(now).toISOString(),
  title: '等待输入',
  ...overrides,
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SessionStore v0.2.0 features', () => {
  it('supports snooze, unsnooze, and auto-waking on higher-priority escalation', () => {
    const store = new SessionStore(undefined, () => now);
    store.ingest(ev({ sessionId: 's1', state: 'waiting_input' }));
    store.ingest(ev({ sessionId: 's2', state: 'running' }));

    expect(store.snooze('s1', 0)).toBe(false);
    expect(store.snooze('s1', -500)).toBe(false);
    expect(store.snooze('s2', 60_000)).toBe(false); // running cannot be snoozed
    expect(store.snooze('s1', 15 * 60_000)).toBe(true);

    const part1 = partitionSessions(store.snapshot().sessions, now);
    expect(part1.attention).toHaveLength(0);
    expect(part1.snoozed.map((s) => s.sessionId)).toEqual(['s1']);

    // Same-priority update keeps snooze intact
    now += 10_000;
    store.ingest(ev({ sessionId: 's1', state: 'waiting_input', title: '仍然等待输入' }));
    expect(partitionSessions(store.snapshot().sessions, now).snoozed).toHaveLength(1);

    // Higher-priority approval event automatically wakes snoozed session
    now += 10_000;
    store.ingest(ev({ sessionId: 's1', state: 'waiting_approval', title: '需要命令审批' }));
    const part2 = partitionSessions(store.snapshot().sessions, now);
    expect(part2.snoozed).toHaveLength(0);
    expect(part2.attention.map((s) => s.sessionId)).toEqual(['s1']);

    // Snooze + manual unsnooze
    expect(store.snooze('s1', 60_000)).toBe(true);
    expect(store.unsnooze('s1')).toBe(true);
    expect(store.unsnooze('s1')).toBe(false);
  });

  it('tracks bounded session history (max 20) and persists pins, mode, and metrics', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-island-v2-'));
    tempDirs.push(dir);
    const storagePath = join(dir, 'sessions.json');

    const store = new SessionStore(storagePath, () => now);
    for (let i = 0; i < 25; i += 1) {
      now += 1000;
      store.ingest(ev({ eventId: `hist-${i}`, sessionId: 's-hist', state: i % 2 === 0 ? 'running' : 'waiting_input', title: `Step ${i}` }));
    }
    expect(store.getSession('s-hist')?.history).toHaveLength(20);
    expect(store.getSession('s-hist')?.history?.[0].eventId).toBe('hist-5');
    expect(store.getSession('s-hist')?.history?.[19].eventId).toBe('hist-24');

    expect(store.togglePin('s-hist')).toBe(true);
    store.setAttentionMode('critical_only');
    store.recordFocusOutcome(true);
    store.recordFocusOutcome(false);

    const reloaded = new SessionStore(storagePath, () => now);
    const snap = reloaded.snapshot();
    expect(snap.attentionMode).toBe('critical_only');
    expect(snap.muted).toBe(false);
    expect(reloaded.getSession('s-hist')?.pinned).toBe(true);
    expect(reloaded.getSession('s-hist')?.history).toHaveLength(20);
    expect(snap.metrics.focusAttempts).toBe(2);
    expect(snap.metrics.focusSuccesses).toBe(1);
    expect(snap.metrics.resolvedAttentions).toBeGreaterThan(0);
  });

  it('migrates legacy v1 persisted store cleanly (muted -> dnd)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-island-v1-'));
    tempDirs.push(dir);
    const storagePath = join(dir, 'sessions.json');
    writeFileSync(storagePath, JSON.stringify({
      version: 1,
      muted: true,
      recentEventIds: ['legacy-1'],
      sessions: [
        {
          eventId: 'legacy-1',
          agent: 'codex',
          sessionId: 'legacy-sess',
          state: 'waiting_approval',
          occurredAt: new Date(now).toISOString(),
          title: 'Legacy Approval',
          receivedAt: now,
          updatedAt: now,
          dismissed: false,
        },
      ],
    }), 'utf8');

    const store = new SessionStore(storagePath, () => now);
    const snap = store.snapshot();
    expect(snap.attentionMode).toBe('dnd');
    expect(snap.muted).toBe(true);
    expect(snap.sessions).toHaveLength(1);

    store.setMuted(false);
    expect(store.snapshot().attentionMode).toBe('all');
    expect(store.snapshot().muted).toBe(false);
  });

  it('tracks attention resolution wait metrics on state transition and dismiss', () => {
    const store = new SessionStore(undefined, () => now);
    store.ingest(ev({ eventId: 'a1', sessionId: 's1', state: 'waiting_approval' }));
    now += 30_000;
    store.ingest(ev({ eventId: 'a2', sessionId: 's1', state: 'running' }));
    expect(store.getMetrics().resolvedAttentions).toBe(1);
    expect(store.getMetrics().totalAttentionWaitMs).toBe(30_000);
    expect(store.getMetrics().maxAttentionWaitMs).toBe(30_000);

    store.ingest(ev({ eventId: 'b1', sessionId: 's2', state: 'error' }));
    now += 90_000;
    store.dismiss('s2');
    expect(store.getMetrics().resolvedAttentions).toBe(2);
    expect(store.getMetrics().totalAttentionWaitMs).toBe(120_000);
    expect(store.getMetrics().maxAttentionWaitMs).toBe(90_000);
  });

  it('sorts pinned sessions ahead within the same priority tier and filters by query/state', () => {
    const store = new SessionStore(undefined, () => now);
    store.ingest(ev({ sessionId: 'older', state: 'waiting_approval', title: 'Older approval', project: { name: 'alpha' } }));
    now += 5000;
    store.ingest(ev({ sessionId: 'newer-pinned', state: 'waiting_approval', title: 'Newer approval', project: { name: 'beta' } }));
    store.togglePin('newer-pinned');

    const sorted = sortSessions(store.snapshot().sessions);
    expect(sorted.map((s) => s.sessionId)).toEqual(['newer-pinned', 'older']);

    expect(filterSessions(sorted, { query: 'beta' }).map((s) => s.sessionId)).toEqual(['newer-pinned']);
    expect(filterSessions(sorted, { filter: 'running' })).toHaveLength(0);
    expect(filterSessions(sorted, { filter: 'attention' })).toHaveLength(2);
  });
});
