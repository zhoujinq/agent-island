import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionStore } from '../electron/core/store';

let now = Date.parse('2026-12-06T02:00:00.000Z');
const event = (overrides: Record<string, unknown> = {}) => ({
  eventId: 'event-1',
  agent: 'codex',
  sessionId: 'session-1',
  state: 'running',
  occurredAt: new Date(now).toISOString(),
  title: '正在运行',
  ...overrides,
});

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('SessionStore', () => {
  it('deduplicates event IDs', () => {
    const store = new SessionStore(undefined, () => now);
    expect(store.ingest(event()).status).toBe('accepted');
    now += 1000;
    const duplicate = store.ingest(event({ title: '不应覆盖' }));
    expect(duplicate.status).toBe('duplicate');
    expect(duplicate.changed).toBe(false);
    expect(store.snapshot().sessions[0].title).toBe('正在运行');
  });

  it('does not roll back a newer state when an old event arrives late', () => {
    const store = new SessionStore(undefined, () => now);
    store.ingest(event({ state: 'done', occurredAt: new Date(now + 10_000).toISOString() }));
    const stale = store.ingest(event({ eventId: 'old-event', state: 'running', occurredAt: new Date(now).toISOString() }));
    expect(stale.status).toBe('stale');
    expect(stale.changed).toBe(false);
    expect(stale.previousState).toBe('done');
    expect(store.snapshot().sessions[0].state).toBe('done');
  });

  it('accepts an event with the exact same occurredAt timestamp when eventId is new', () => {
    const store = new SessionStore(undefined, () => now);
    const sameTime = new Date(now).toISOString();
    store.ingest(event({ eventId: 'eq-1', state: 'running', occurredAt: sameTime }));
    const next = store.ingest(event({ eventId: 'eq-2', state: 'waiting_approval', occurredAt: sameTime }));
    expect(next.status).toBe('accepted');
    expect(next.previousState).toBe('running');
    expect(next.changed).toBe(true);
    expect(store.snapshot().sessions[0].state).toBe('waiting_approval');
  });

  it('tracks approval flow transitions, previousState, changed flag, and preserves receivedAt', () => {
    const store = new SessionStore(undefined, () => now);
    const start = now;
    const r1 = store.ingest(event({ eventId: 'flow-1', state: 'running', occurredAt: new Date(now).toISOString() }));
    expect(r1.changed).toBe(true);
    expect(r1.previousState).toBeUndefined();

    now += 2000;
    const r2 = store.ingest(event({ eventId: 'flow-2', state: 'running', title: '仍在运行', occurredAt: new Date(now).toISOString() }));
    expect(r2.changed).toBe(false);
    expect(r2.previousState).toBe('running');

    now += 2000;
    const r3 = store.ingest(event({ eventId: 'flow-3', state: 'waiting_approval', occurredAt: new Date(now).toISOString() }));
    expect(r3.changed).toBe(true);
    expect(r3.previousState).toBe('running');
    expect(r3.session?.receivedAt).toBe(start);
    expect(r3.session?.updatedAt).toBe(now);
  });

  it('allows a genuinely newer running event after completion', () => {
    const store = new SessionStore(undefined, () => now);
    store.ingest(event({ state: 'done' }));
    now += 1000;
    const result = store.ingest(event({ eventId: 'event-2', state: 'running', occurredAt: new Date(now + 1000).toISOString() }));
    expect(result.status).toBe('accepted');
    expect(store.snapshot().sessions[0].state).toBe('running');
  });

  it('keeps separate sessions with the same project agent', () => {
    const store = new SessionStore(undefined, () => now);
    store.ingest(event());
    store.ingest(event({ eventId: 'event-2', sessionId: 'session-2' }));
    expect(store.snapshot().sessions).toHaveLength(2);
  });

  it('resurfaces a dismissed session when a new event arrives and keeps dismiss idempotent', () => {
    const store = new SessionStore(undefined, () => now);
    let emits = 0;
    const unsubscribe = store.subscribe(() => { emits += 1; });

    store.ingest(event());
    expect(store.dismiss('missing-session')).toBe(false);
    expect(store.dismiss('session-1')).toBe(true);
    const emitsAfterDismiss = emits;
    expect(store.dismiss('session-1')).toBe(false);
    expect(emits).toBe(emitsAfterDismiss);
    expect(store.snapshot().sessions).toHaveLength(0);

    store.ingest(event({ eventId: 'event-2', state: 'waiting_input', occurredAt: new Date(now + 1000).toISOString() }));
    expect(store.snapshot().sessions).toHaveLength(1);
    unsubscribe();
    store.setMuted(true);
    expect(emits).toBe(emitsAfterDismiss + 1);
  });

  it('clears both done and offline sessions while keeping attention and running sessions visible', () => {
    const store = new SessionStore(undefined, () => now);
    store.ingest(event({ eventId: 'e-done', sessionId: 's-done', state: 'done' }));
    store.ingest(event({ eventId: 'e-off', sessionId: 's-off', state: 'offline' }));
    store.ingest(event({ eventId: 'e-err', sessionId: 's-err', state: 'error' }));
    store.ingest(event({ eventId: 'e-run', sessionId: 's-run', state: 'running' }));
    expect(store.clearFinished()).toBe(2);
    expect(store.clearFinished()).toBe(0);
    expect(store.snapshot().sessions.map((s) => s.state)).toEqual(['error', 'running']);
  });

  it('evicts event IDs beyond the 2000-entry ring buffer without breaking on persisted duplicates', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-island-ring-'));
    temporaryDirectories.push(directory);
    const storagePath = join(directory, 'sessions.json');
    writeFileSync(storagePath, JSON.stringify({
      version: 1,
      muted: false,
      recentEventIds: ['dup-id', 'dup-id'],
      sessions: [],
    }));
    const store = new SessionStore(storagePath, () => now);
    for (let i = 0; i < 1999; i += 1) {
      store.ingest(event({ eventId: `fill-${i}`, occurredAt: new Date(now + i).toISOString() }));
    }
    // 1 ('dup-id') + 1999 ('fill-*') === 2000, so 'dup-id' must still be deduplicated
    expect(store.ingest(event({ eventId: 'dup-id', occurredAt: new Date(now + 3000).toISOString() })).status).toBe('duplicate');
    // Adding one more evicts 'dup-id'
    store.ingest(event({ eventId: 'overflow-1', occurredAt: new Date(now + 4000).toISOString() }));
    expect(store.ingest(event({ eventId: 'dup-id', occurredAt: new Date(now + 5000).toISOString() })).status).toBe('accepted');
  });

  it('filters out corrupted persisted sessions with invalid states while keeping valid ones', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-island-corrupt-record-'));
    temporaryDirectories.push(directory);
    const storagePath = join(directory, 'sessions.json');
    writeFileSync(storagePath, JSON.stringify({
      version: 1,
      muted: false,
      recentEventIds: [],
      sessions: [
        {
          eventId: 'bad-1', sessionId: 'bad-s', agent: 'codex', state: 'bogus_state',
          occurredAt: new Date(now).toISOString(), title: 'bad', receivedAt: now, updatedAt: now, dismissed: false,
        },
        {
          eventId: 'good-1', sessionId: 'good-s', agent: 'codex', state: 'waiting_approval',
          occurredAt: new Date(now).toISOString(), title: 'good', receivedAt: now, updatedAt: now, dismissed: false,
        },
      ],
    }));

    const restored = new SessionStore(storagePath, () => now);
    expect(restored.snapshot().sessions.map((s) => s.sessionId)).toEqual(['good-s']);
  });

  it('persists sessions and the mute preference across restarts', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-island-store-'));
    temporaryDirectories.push(directory);
    const storagePath = join(directory, 'sessions.json');
    const store = new SessionStore(storagePath, () => now);
    store.ingest(event());
    store.setMuted(true);

    const restored = new SessionStore(storagePath, () => now);
    expect(restored.snapshot().muted).toBe(true);
    expect(restored.snapshot().sessions[0].sessionId).toBe('session-1');
    expect(restored.ingest(event()).status).toBe('duplicate');
  });

  it('starts cleanly when the local cache is damaged', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-island-damaged-'));
    temporaryDirectories.push(directory);
    const storagePath = join(directory, 'sessions.json');
    writeFileSync(storagePath, '{not-json');
    expect(() => new SessionStore(storagePath, () => now)).not.toThrow();
  });
});
