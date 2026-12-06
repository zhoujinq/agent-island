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
    expect(store.snapshot().sessions[0].title).toBe('正在运行');
  });

  it('does not roll back a newer state when an old event arrives late', () => {
    const store = new SessionStore(undefined, () => now);
    store.ingest(event({ state: 'done', occurredAt: new Date(now + 10_000).toISOString() }));
    const stale = store.ingest(event({ eventId: 'old-event', state: 'running', occurredAt: new Date(now).toISOString() }));
    expect(stale.status).toBe('stale');
    expect(store.snapshot().sessions[0].state).toBe('done');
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

  it('resurfaces a dismissed session when a new event arrives', () => {
    const store = new SessionStore(undefined, () => now);
    store.ingest(event());
    store.dismiss('session-1');
    expect(store.snapshot().sessions).toHaveLength(0);
    store.ingest(event({ eventId: 'event-2', state: 'waiting_input', occurredAt: new Date(now + 1000).toISOString() }));
    expect(store.snapshot().sessions).toHaveLength(1);
  });

  it('clears finished sessions but leaves errors visible', () => {
    const store = new SessionStore(undefined, () => now);
    store.ingest(event({ state: 'done' }));
    store.ingest(event({ eventId: 'event-2', sessionId: 'session-2', state: 'error' }));
    expect(store.clearFinished()).toBe(1);
    expect(store.snapshot().sessions[0].state).toBe('error');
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
