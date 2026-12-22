import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startEventServer } from '../electron/core/server';
import { SessionStore } from '../electron/core/store';
import type { IngestResult } from '../electron/core/store';
import { AdapterObservability } from '../electron/adapters/observability';
import { parseAdapterPath, WebhookIngressAdapter } from '../electron/adapters/webhook';

const token = 'test-token-0123456789abcdef0123456789abcdef';
let server: Server;
let baseUrl: string;
let store: SessionStore;
let observability: AdapterObservability;
let receivedEvents: IngestResult[];

beforeEach(async () => {
  store = new SessionStore();
  observability = new AdapterObservability();
  receivedEvents = [];
  server = startEventServer({
    config: { version: 1, port: 0, token },
    store,
    observability,
    onEvent: (result) => receivedEvents.push(result),
  });
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.close();
  await once(server, 'close');
});

const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

function post(source: string, body: unknown, headers: Record<string, string> = auth) {
  return fetch(`${baseUrl}/v1/adapters/${source}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('webhook ingress POST /v1/adapters/:source', () => {
  it('requires the bearer token', async () => {
    expect((await post('codex', { type: 'agent-turn-complete' }, { 'Content-Type': 'application/json' })).status).toBe(401);
  });

  it('accepts each preset and stores normalized sessions', async () => {
    const claude = await post('claude-code', { hook_event_name: 'PermissionRequest', session_id: 'c1', tool_use_id: 't1' });
    expect(claude.status).toBe(200);
    expect(await claude.json()).toMatchObject({ ok: true, source: 'claude-code', canonical: 'needs_attention', state: 'waiting_approval', status: 'accepted' });

    const codex = await post('codex', { type: 'agent-turn-complete', 'thread-id': 'x1', 'turn-id': 'u1' });
    expect(await codex.json()).toMatchObject({ canonical: 'completed', state: 'done' });

    const openclaw = await post('openclaw', { event: 'run.error', sessionKey: 'o1', message: 'boom' });
    expect(await openclaw.json()).toMatchObject({ canonical: 'error', state: 'error' });

    const generic = await post('generic', { kind: 'needs_attention', session_id: 'g1', agent: 'script' });
    expect(await generic.json()).toMatchObject({ canonical: 'needs_attention', state: 'waiting_input' });

    expect(store.snapshot().sessions).toHaveLength(4);
    expect(receivedEvents).toHaveLength(4);
    expect(observability.snapshot().adapterAcceptedEvents).toBe(4);
  });

  it('deduplicates repeated adapter deliveries', async () => {
    await post('codex', { type: 'agent-turn-complete', 'thread-id': 'x1', 'turn-id': 'u1' });
    const again = await post('codex', { type: 'agent-turn-complete', 'thread-id': 'x1', 'turn-id': 'u1' });
    expect(await again.json()).toMatchObject({ status: 'duplicate' });
  });

  it('returns 202 for unrecognized vendor events', async () => {
    const response = await post('claude-code', { hook_event_name: 'SomethingNew' });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: true, status: 'ignored' });
    expect(observability.snapshot().ignoredEvents).toBe(1);
  });

  it('returns structured 400 diagnostics and counts rejectedEvents', async () => {
    const invalid = await post('generic', {
      event_id: 'e', agent: 'a', session_id: 's', state: 'paused', occurred_at: 'yesterday', title: '',
    });
    expect(invalid.status).toBe(400);
    const body = await invalid.json();
    expect(body.ok).toBe(false);
    expect(body.issues.map((issue: { path: string }) => issue.path).sort()).toEqual(['occurred_at', 'state', 'title']);

    const missing = await post('claude-code', { session_id: 'c1' });
    expect(missing.status).toBe(400);
    expect((await missing.json()).issues).toHaveLength(1);

    const malformed = await post('codex', '{oops');
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ ok: false, error: 'Malformed JSON' });

    const polluted = await post('codex', '{"type":"agent-turn-complete","__proto__":{"polluted":true}}');
    expect(polluted.status).toBe(400);
    expect((await polluted.json()).error).toMatch(/Forbidden key/);

    const arrayBody = await post('codex', [1, 2]);
    expect(arrayBody.status).toBe(400);

    expect(observability.snapshot().rejectedEvents).toBe(5);
    const stats = await (await fetch(`${baseUrl}/v1/stats`, { headers: auth })).json();
    expect(stats.adapters.rejectedEvents).toBe(5);
  });

  it('returns 404 for unknown sources and 405 for wrong methods', async () => {
    const unknown = await post('gemini-cli', {});
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).supported_sources).toEqual(['claude-code', 'codex', 'openclaw', 'generic']);

    expect((await fetch(`${baseUrl}/v1/adapters/codex`, { headers: auth })).status).toBe(405);
    expect((await fetch(`${baseUrl}/v1/adapters`, { method: 'POST', headers: auth })).status).toBe(405);
  });

  it('lists adapter sources and metrics', async () => {
    const response = await fetch(`${baseUrl}/v1/adapters`, { headers: auth });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, ingress: 'POST /v1/adapters/:source', adapters: { rejectedEvents: 0 } });
  });

  it('rejects oversized bodies with 413', async () => {
    const response = await post('generic', JSON.stringify({ kind: 'done', summary: 'x'.repeat(70_000) }));
    expect(response.status).toBe(413);
  });

  it('keeps serving after a burst of bad requests', async () => {
    for (let i = 0; i < 20; i += 1) await post('generic', 'garbage');
    expect((await fetch(`${baseUrl}/health`, { headers: auth })).status).toBe(200);
  });
});

describe('WebhookIngressAdapter unit', () => {
  it('parses adapter paths safely', () => {
    expect(parseAdapterPath('/v1/adapters/codex')).toEqual({ matched: true, source: 'codex' });
    expect(parseAdapterPath('/v1/adapters/')).toEqual({ matched: true, source: '' });
    expect(parseAdapterPath('/v1/adapters/a/b')).toEqual({ matched: false, source: '' });
    expect(parseAdapterPath('/v1/adapters/%E0%A4%A')).toEqual({ matched: true, source: '%E0%A4%A' });
    expect(parseAdapterPath('/v1/events')).toEqual({ matched: false, source: '' });
  });

  it('never throws on hostile payloads', () => {
    const adapter = new WebhookIngressAdapter(new SessionStore(), new AdapterObservability());
    const hostile: unknown[] = [undefined, null, 1, 'str', [], Object.create(null), { get type() { throw new Error('trap'); } }];
    for (const payload of hostile) {
      const result = adapter.handle('codex', payload);
      expect([200, 202, 400]).toContain(result.status);
    }
  });
});
