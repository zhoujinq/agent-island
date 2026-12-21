import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startEventServer } from '../electron/core/server';
import { SessionStore } from '../electron/core/store';
import type { IngestResult } from '../electron/core/store';

const token = 'test-token-0123456789abcdef0123456789abcdef';
let server: Server;
let baseUrl: string;
let receivedEvents: IngestResult[];

beforeEach(async () => {
  receivedEvents = [];
  server = startEventServer({
    config: { version: 1, port: 0, token },
    store: new SessionStore(undefined, () => Date.now()),
    onEvent: (result) => receivedEvents.push(result),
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
  it('requires a valid bearer token for health checks', async () => {
    expect((await fetch(`${baseUrl}/health`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/health`, { headers: { Authorization: `Basic ${token}` } })).status).toBe(401);
    expect((await fetch(`${baseUrl}/health`, { headers: { Authorization: 'Bearer wrong-token' } })).status).toBe(401);
    const response = await fetch(`${baseUrl}/health`, { headers: auth });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, service: 'agent-island' });
  });

  it('enforces route paths and HTTP methods', async () => {
    expect((await fetch(`${baseUrl}/v1/unknown`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${baseUrl}/v1/events`, { method: 'GET', headers: auth })).status).toBe(405);
  });

  it('accepts a valid event, recognizes duplicates and stale events, and notifies onEvent', async () => {
    const newerTime = '2026-12-06T02:05:00.000Z';
    const olderTime = '2026-12-06T02:00:00.000Z';
    const event = {
      event_id: 'server-event-1', agent: 'codex', session_id: 'server-session',
      state: 'done', occurred_at: newerTime, title: '完成',
    };
    const first = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(event),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, status: 'accepted', state: 'done' });

    const duplicate = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(event),
    });
    expect(await duplicate.json()).toMatchObject({ ok: true, status: 'duplicate' });

    const stale = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...event, event_id: 'server-event-old', state: 'running', occurred_at: olderTime }),
    });
    expect(stale.status).toBe(200);
    expect(await stale.json()).toMatchObject({ ok: true, status: 'stale', state: 'done' });
    expect(receivedEvents.map((item) => item.status)).toEqual(['accepted', 'duplicate', 'stale']);
  });

  it('rejects malformed JSON, unsupported states, and oversized payloads', async () => {
    const malformed = await fetch(`${baseUrl}/v1/events`, { method: 'POST', headers: auth, body: '{broken' });
    expect(malformed.status).toBe(400);

    const invalid = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST', headers: auth, body: JSON.stringify({ state: 'guessing' }),
    });
    expect(invalid.status).toBe(400);

    const oversized = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(65 * 1024) }),
    });
    expect(oversized.status).toBe(413);
  });

  it('does not enable cross-origin browser access', async () => {
    const response = await fetch(`${baseUrl}/health`, { headers: auth });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('exposes authenticated read-only /v1/sessions and /v1/stats endpoints', async () => {
    expect((await fetch(`${baseUrl}/v1/sessions`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/v1/stats`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/v1/sessions`, { method: 'POST', headers: auth })).status).toBe(405);
    expect((await fetch(`${baseUrl}/v1/stats`, { method: 'POST', headers: auth })).status).toBe(405);

    const event = {
      event_id: 'stats-ev-1',
      agent: 'claude-code',
      session_id: 'stats-sess',
      state: 'waiting_approval',
      occurred_at: '2026-12-22T06:00:00.000Z',
      title: '等待发布审批',
    };
    await fetch(`${baseUrl}/v1/events`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });

    const sessionsRes = await fetch(`${baseUrl}/v1/sessions`, { headers: auth });
    expect(sessionsRes.status).toBe(200);
    const sessionsBody = await sessionsRes.json();
    expect(sessionsBody).toMatchObject({
      ok: true,
      attention_mode: 'all',
      counts: { running: 0, attention: 1, done: 0 },
    });
    expect(sessionsBody.sessions).toHaveLength(1);

    const statsRes = await fetch(`${baseUrl}/v1/stats`, { headers: auth });
    expect(statsRes.status).toBe(200);
    const statsBody = await statsRes.json();
    expect(statsBody).toMatchObject({
      ok: true,
      attention_mode: 'all',
      metrics: { acceptedEvents: 1, duplicateEvents: 0, staleEvents: 0 },
    });
  });
});
