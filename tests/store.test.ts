import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../electron/core/store';

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    event_id: 'event-1',
    agent: 'codex',
    session_id: 'session-1',
    state: 'running',
    occurred_at: '2026-12-06T10:00:00.000Z',
    title: 'Working',
    ...overrides,
  };
}

test('duplicate event IDs do not reset a newer state', () => {
  const store = new SessionStore();
  assert.equal(store.ingest(makeEvent()).ok, true);
  store.ingest(makeEvent({ event_id: 'event-2', state: 'done', occurred_at: '2026-12-06T10:01:00.000Z' }));
  const duplicate = store.ingest(makeEvent());
  assert.equal(duplicate.ok, true);
  if (duplicate.ok) assert.equal(duplicate.status, 'duplicate');
  assert.equal(store.getSession('session-1')?.state, 'done');
});

test('out-of-order event cannot overwrite newer session state', () => {
  const store = new SessionStore();
  store.ingest(makeEvent({ state: 'done', occurred_at: '2026-12-06T10:02:00.000Z' }));
  const stale = store.ingest(makeEvent({ event_id: 'event-old', state: 'running', occurred_at: '2026-12-06T10:00:00.000Z' }));
  assert.equal(stale.ok, true);
  if (stale.ok) assert.equal(stale.status, 'stale');
  assert.equal(store.getSession('session-1')?.state, 'done');
});

test('dismissed session reappears on a new event', () => {
  const store = new SessionStore();
  store.ingest(makeEvent());
  store.dismiss('session-1');
  assert.equal(store.snapshot().sessions.length, 0);
  store.ingest(makeEvent({ event_id: 'event-2', state: 'waiting_input', occurred_at: '2026-12-06T10:01:00.000Z' }));
  assert.equal(store.snapshot().sessions.length, 1);
});

test('sessions and muted preference survive restart', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'island-store-')), 'sessions.json');
  const store = new SessionStore(path);
  store.ingest(makeEvent({ state: 'done' }));
  store.setMuted(true);

  const restored = new SessionStore(path);
  assert.equal(restored.getSession('session-1')?.state, 'done');
  assert.equal(restored.snapshot().muted, true);
  assert.ok(readFileSync(path, 'utf8').includes('recentEventIds'));
});
