import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { startEventServer } from '../electron/core/server';
import { SessionStore } from '../electron/core/store';

const token = randomBytes(24).toString('hex');
const body = {
  event_id: 'http-event-1',
  agent: 'claude-code',
  session_id: 'http-session',
  state: 'waiting_input',
  occurred_at: new Date().toISOString(),
  title: 'Question',
};

async function setup() {
  const store = new SessionStore();
  const server = startEventServer({ config: { version: 1, port: 0, token }, store });
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return { store, server, url: `http://127.0.0.1:${port}/v1/events` };
}

test('event endpoint requires bearer authentication', async (t) => {
  const { server, url } = await setup();
  t.after(() => server.close());
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 401);
});

test('authenticated loopback client can submit an event', async (t) => {
  const { store, server, url } = await setup();
  t.after(() => server.close());
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json() as { ok: boolean; status: string };
  assert.equal(response.status, 200);
  assert.equal(result.status, 'accepted');
  assert.equal(store.getSession('http-session')?.state, 'waiting_input');
});

test('CORS is not enabled for browser origins', async (t) => {
  const { server, url } = await setup();
  t.after(() => server.close());
  const response = await fetch(url, {
    method: 'OPTIONS',
    headers: { Authorization: `Bearer ${token}`, Origin: 'https://example.com' },
  });
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});
