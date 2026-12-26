import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { summarizeMetrics } from '../../shared/rules';
import { getSnapshotCounts } from '../../shared/view';
import type { RuntimeConfig } from './config';
import type { IngestResult, SessionStore } from './store';
import { ADAPTER_SOURCES } from '../../shared/adapters';
import { AdapterObservability } from '../adapters/observability';
import { parseAdapterPath, WebhookIngressAdapter } from '../adapters/webhook';
import { safeJsonParse } from '../../shared/protocol';
import { createDisabledWin11ObserverStats } from '../../shared/observers';
import type { Win11ObserverStats } from '../../shared/observers';

const MAX_BODY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const HEADERS_TIMEOUT_MS = 5_000;

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.headersSent || response.writableEnded) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function isLoopback(request: IncomingMessage): boolean {
  const address = request.socket.remoteAddress;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

async function readBodyText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error('BODY_TOO_LARGE');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function startEventServer(options: {
  config: RuntimeConfig;
  store: SessionStore;
  onEvent?: (result: IngestResult) => void;
  onError?: (error: Error) => void;
  observability?: AdapterObservability;
  notificationBridgeEnabled?: boolean;
  getWin11ObserverStats?: () => Win11ObserverStats;
}): Server {
  const { config, store, onEvent, onError } = options;
  const observability = options.observability ?? new AdapterObservability();
  const notificationBridgeEnabled = options.notificationBridgeEnabled ?? false;
  const webhookIngress = new WebhookIngressAdapter(store, observability);

  const server = createServer(async (request, response) => {
    try {
      if (!isLoopback(request)) {
        sendJson(response, 403, { ok: false, error: 'Loopback clients only' });
        return;
      }
      if (!authorized(request, config.token)) {
        sendJson(response, 401, { ok: false, error: 'Invalid bearer token' });
        return;
      }

      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/health') {
        if (request.method !== 'GET') {
          sendJson(response, 405, { ok: false, error: 'Use GET for health checks' });
          return;
        }
        sendJson(response, 200, { ok: true, service: 'agent-island', version: 2 });
        return;
      }

      if (pathname === '/v1/sessions') {
        if (request.method !== 'GET') {
          sendJson(response, 405, { ok: false, error: 'Use GET for sessions' });
          return;
        }
        const snap = store.snapshot();
        sendJson(response, 200, {
          ok: true,
          attention_mode: snap.attentionMode,
          muted: snap.muted,
          counts: getSnapshotCounts(snap),
          sessions: snap.sessions,
          updated_at: snap.updatedAt,
        });
        return;
      }

      if (pathname === '/v1/stats') {
        if (request.method !== 'GET') {
          sendJson(response, 405, { ok: false, error: 'Use GET for stats' });
          return;
        }
        const snap = store.snapshot();
        sendJson(response, 200, {
          ok: true,
          attention_mode: snap.attentionMode,
          counts: getSnapshotCounts(snap),
          metrics: snap.metrics,
          summary: summarizeMetrics(snap.metrics),
          adapters: observability.snapshot(),
          notification_bridge: observability.notificationBridgeStats(notificationBridgeEnabled),
          win11_observer: options.getWin11ObserverStats ? options.getWin11ObserverStats() : createDisabledWin11ObserverStats(),
          updated_at: snap.updatedAt,
        });
        return;
      }

      if (pathname === '/v1/adapters') {
        if (request.method !== 'GET') {
          sendJson(response, 405, { ok: false, error: 'Use GET to list adapters' });
          return;
        }
        sendJson(response, 200, {
          ok: true,
          sources: [...ADAPTER_SOURCES],
          ingress: 'POST /v1/adapters/:source',
          adapters: observability.snapshot(),
        });
        return;
      }

      const adapterPath = parseAdapterPath(pathname);
      if (adapterPath.matched) {
        if (request.method !== 'POST') {
          sendJson(response, 405, { ok: false, error: 'Use POST for adapter events' });
          return;
        }
        let payload: unknown;
        try {
          const parsed = safeJsonParse(await readBodyText(request));
          if (!parsed.ok) {
            observability.increment('rejectedEvents');
            sendJson(response, 400, {
              ok: false,
              source: adapterPath.source,
              error: parsed.error,
              issues: [{ path: '$', code: parsed.error === 'Malformed JSON' ? 'type' : 'forbidden_key', message: parsed.error }],
            });
            return;
          }
          payload = parsed.value;
        } catch (error) {
          if (error instanceof Error && error.message === 'BODY_TOO_LARGE') {
            observability.increment('rejectedEvents');
            sendJson(response, 413, { ok: false, error: 'Event body exceeds 64 KiB' });
            return;
          }
          throw error;
        }
        const result = webhookIngress.handle(adapterPath.source, payload);
        if (result.ingest?.ok) onEvent?.(result.ingest);
        sendJson(response, result.status, result.body);
        return;
      }

      if (pathname !== '/v1/events') {
        sendJson(response, 404, { ok: false, error: 'Not found' });
        return;
      }
      if (request.method !== 'POST') {
        sendJson(response, 405, { ok: false, error: 'Use POST for events' });
        return;
      }

      const rawBody = await readBodyText(request);
      const parsed = safeJsonParse(rawBody);
      if (!parsed.ok) {
        sendJson(response, 400, { ok: false, error: parsed.error });
        return;
      }

      const result = store.ingest(parsed.value);
      if (!result.ok) {
        sendJson(response, 400, result);
        return;
      }
      onEvent?.(result);
      sendJson(response, 200, {
        ok: true,
        status: result.status,
        session_id: result.session?.sessionId,
        state: result.session?.state,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'BODY_TOO_LARGE') {
        sendJson(response, 413, { ok: false, error: 'Event body exceeds 64 KiB' });
        return;
      }
      sendJson(response, 500, { ok: false, error: 'Internal server error' });
    }
  });

  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.on('clientError', (_error, socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
  if (onError) server.on('error', onError);
  server.listen(config.port, '127.0.0.1');
  return server;
}
