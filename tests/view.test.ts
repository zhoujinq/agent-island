import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDemoSnapshot } from '../shared/demo';
import { formatDuration, getLongestWait, getSnapshotCounts, sortSessions } from '../shared/view';

test('attention sessions sort before running sessions', () => {
  const snapshot = createDemoSnapshot();
  const sorted = sortSessions(snapshot.sessions);
  assert.equal(sorted[0]?.state, 'waiting_approval');
  assert.equal(getSnapshotCounts(snapshot).attention, 3);
  assert.equal(getSnapshotCounts(snapshot).running, 2);
});

test('oldest attention wait drives collapsed timer', () => {
  const now = Date.parse('2026-12-06T12:00:00.000Z');
  const snapshot = createDemoSnapshot(now);
  const wait = getLongestWait(snapshot.sessions, now);
  assert.equal(wait, 7 * 60_000 + 32_000);
  assert.equal(formatDuration(wait ?? 0), '07:32');
});
