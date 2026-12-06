import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startEventServer } from '../electron/core/server';
import { SessionStore } from '../electron/core/store';

const token = 'test-token-0123456789abcdef0123456789abcdef';
let server: Server;
let baseUrl: string;

beforeEach(async () => {
  server = startEventServer({
    config: { version: 1, port: 0, token },
    store: new SessionStore(undefined, () => Date.now()),
  });
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.close();
  await once(server, 'close');
});

const auth = { Authorization: `Bearer ${token}` };

describe('local event server', () => {
  it('requires a bearer token for health checks', async () => {
    expect((await fetch(`${baseUrl}/health`)).status).toBe(401);
    const response = await fetch(`${baseUrl}/health`, { headers: auth });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, service: 'agent-island' });
  });

  it('accepts a valid event and recognizes a duplicate', async () => {
    const event = {
      event_id: 'server-event-1', agent: 'codex', session_id: 'server-session',
      state: 'done', occurred_at: new Date().toISOString(), title: '完成',
    };
    const first = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(event),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, status: 'accepted' });

    const duplicate = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(event),
    });
    expect(await duplicate.json()).toMatchObject({ ok: true, status: 'duplicate' });
  });

  it('rejects malformed JSON and unsupported states', async () => {
    const malformed = await fetch(`${baseUrl}/v1/events`, { method: 'POST', headers: auth, body: '{broken' });
    expect(malformed.status).toBe(400);

    const invalid = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST', headers: auth, body: JSON.stringify({ state: 'guessing' }),
    });
    expect(invalid.status).toBe(400);
  });

  it('does not enable cross-origin browser access', async () => {
    const response = await fetch(`${baseUrl}/health`, { headers: auth });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});
