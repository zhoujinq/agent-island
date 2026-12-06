import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEvent } from '../electron/core/events';

const event = {
  event_id: 'event-1',
  agent: 'claude-code',
  session_id: 'session-1',
  state: 'running',
  occurred_at: '2026-12-06T10:00:00.000Z',
  title: 'Running',
};

test('valid events are normalized', () => {
  const result = normalizeEvent(event);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.event.agent, 'claude-code');
});

test('invalid state is rejected', () => {
  assert.equal(normalizeEvent({ ...event, state: 'thinking' }).ok, false);
});

test('invalid timestamp is rejected', () => {
  assert.equal(normalizeEvent({ ...event, occurred_at: 'not-a-date' }).ok, false);
});

test('source metadata accepts snake_case fields', () => {
  const result = normalizeEvent({ ...event, source: { kind: 'vscode', process_id: 42, window_title: 'Test' } });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.event.source?.processId, 42);
});
