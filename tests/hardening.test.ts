import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonlLineBuffer, JsonlWatcherAdapter } from '../electron/adapters/jsonl';
import { getRuntimePaths, loadOrCreateConfig } from '../electron/core/config';
import { startEventServer } from '../electron/core/server';
import { MAX_DISMISSED_SESSIONS, SessionStore } from '../electron/core/store';
import {
  DoubaoLogFileReader,
  ReadOnlySqliteClient,
  Win11AgentObserver,
} from '../electron/observers/win11-observer';
import { CodexTurnTracker, GrokBotNotificationTracker } from '../shared/observers';
import type { AgentEvent } from '../shared/types';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const tempDirs: string[] = [];
const activeServers: Server[] = [];

function makeTempDir(prefix = 'agent-island-harden-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSqliteDb(dbPath: string, setupSql: string): boolean {
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
    };
    const db = new mod.DatabaseSync(dbPath);
    try {
      db.exec(setupSql);
    } finally {
      db.close();
    }
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server) {
      server.close();
      await once(server, 'close');
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('HTTP server /v1/events hardening', () => {
  const token = 'hardening-token-0123456789abcdef0123456789abcdef';
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  async function bootServer(store = new SessionStore(undefined, () => Date.now())) {
    const server = startEventServer({
      config: { version: 1, port: 0, token },
      store,
    });
    activeServers.push(server);
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { server, baseUrl };
  }

  it('rejects prototype-pollution keys and deeply nested JSON on /v1/events', async () => {
    const { server, baseUrl } = await bootServer();
    expect(server.requestTimeout).toBeGreaterThan(0);
    expect(server.headersTimeout).toBeGreaterThan(0);

    const protoRes = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST',
      headers: auth,
      body: '{"__proto__":{"polluted":true},"event_id":"e1","agent":"codex","session_id":"s1","state":"done","occurred_at":"2026-12-26T00:00:00.000Z","title":"x"}',
    });
    expect(protoRes.status).toBe(400);
    expect((await protoRes.json()).error).toContain('Forbidden key');

    const deepObj = '{"a":{"b":{"c":{"d":{"e":{"f":{"g":{"h":{"i":{"j":1}}}}}}}}}}';
    const deepRes = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST',
      headers: auth,
      body: deepObj,
    });
    expect(deepRes.status).toBe(400);
  });

  it('returns HTTP 500 instead of misleading 400 when store.ingest throws unexpectedly', async () => {
    const store = new SessionStore(undefined, () => Date.now());
    store.ingest = () => {
      throw new Error('ENOSPC: simulated disk full');
    };
    const { baseUrl } = await bootServer(store);
    const res = await fetch(`${baseUrl}/v1/events`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        event_id: 'e-500',
        agent: 'codex',
        session_id: 's-500',
        state: 'done',
        occurred_at: '2026-12-26T00:00:00.000Z',
        title: 'ok',
      }),
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: 'Internal server error' });
  });
});

describe('Config and SessionStore resilience & memory bounds', () => {
  it('replaces poisoned or truncated config.json without leaving .tmp files behind', () => {
    const dir = makeTempDir();
    const paths = getRuntimePaths(dir);
    writeFileSync(paths.configPath, '{"__proto__":{"evil":1},"token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}', 'utf8');

    const config = loadOrCreateConfig(paths);
    expect(config.token).not.toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(config.token.length).toBeGreaterThanOrEqual(32);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('sanitizes corrupted nested source/project fields on SessionStore load and ignores poisoned JSON', () => {
    const dir = makeTempDir();
    const sessionsPath = join(dir, 'sessions.json');

    // Corrupted nested fields in an otherwise valid session record
    writeFileSync(sessionsPath, JSON.stringify({
      version: 2,
      muted: false,
      attentionMode: 'all',
      recentEventIds: ['e1'],
      sessions: [
        {
          eventId: 'e1',
          sessionId: 's1',
          agent: 'codex',
          state: 'done',
          title: 'Finished',
          occurredAt: '2026-12-26T00:00:00.000Z',
          receivedAt: 1000,
          updatedAt: 1000,
          dismissed: false,
          project: 'not-an-object',
          source: { kind: 'invalid-kind', processId: -99, deeplink: 12345 },
        },
      ],
    }), 'utf8');

    const store = new SessionStore(sessionsPath, () => 2000);
    const loaded = store.getSession('s1');
    expect(loaded).toBeDefined();
    expect(loaded?.project).toBeUndefined();
    expect(loaded?.source).toEqual({ kind: 'unknown' });

    // Poisoned __proto__ sessions.json is safely ignored
    writeFileSync(sessionsPath, '{"__proto__":{"p":1},"sessions":[]}', 'utf8');
    const store2 = new SessionStore(sessionsPath, () => 2000);
    expect(store2.snapshot().sessions).toEqual([]);
  });

  it('caps dismissed sessions at MAX_DISMISSED_SESSIONS while keeping active sessions intact', () => {
    const dir = makeTempDir();
    const sessionsPath = join(dir, 'sessions.json');
    let clock = 1_700_000_000_000;
    const store = new SessionStore(undefined, () => {
      clock += 10;
      return clock;
    });

    // Create 1 active session
    store.ingest({
      event_id: 'active-ev',
      agent: 'codex',
      session_id: 'active-session',
      state: 'running',
      occurred_at: '2026-12-26T00:00:00.000Z',
      title: 'Running',
    });

    // Create and dismiss MAX_DISMISSED_SESSIONS + 25 sessions
    const totalDismissed = MAX_DISMISSED_SESSIONS + 25;
    for (let i = 0; i < totalDismissed; i += 1) {
      store.ingest({
        event_id: `d-ev-${i}`,
        agent: 'codex',
        session_id: `dismissed-${i}`,
        state: 'done',
        occurred_at: '2026-12-26T00:00:01.000Z',
        title: `Done ${i}`,
      });
      store.dismiss(`dismissed-${i}`);
    }

    expect(store.getSession('active-session')).toBeDefined();
    expect(store.getSession('dismissed-0')).toBeUndefined();
    expect(store.getSession(`dismissed-${totalDismissed - 1}`)).toBeDefined();

    // Verify persistence works cleanly with no leftover .tmp files
    const persistedStore = new SessionStore(sessionsPath, () => clock);
    persistedStore.ingest({
      event_id: 'persist-1',
      agent: 'codex',
      session_id: 'persist-s1',
      state: 'done',
      occurred_at: '2026-12-26T00:00:02.000Z',
      title: 'Persisted',
    });
    expect(JSON.parse(readFileSync(sessionsPath, 'utf8')).sessions).toHaveLength(1);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('JsonlLineBuffer & JsonlWatcherAdapter race and memory hardening', () => {
  it('does not retain a huge backing ArrayBuffer for a tiny partial trailing line', () => {
    const buffer = new JsonlLineBuffer();
    const bigLine = 'a'.repeat(10_000) + '\ntail';
    const lines = buffer.push(Buffer.from(bigLine, 'utf8'));
    expect(lines).toHaveLength(1);
    expect(buffer.pendingBytes).toBe(4);
    // Complete the trailing line with multi-byte UTF-8 split across chunks
    const chinese = Buffer.from('完成\n', 'utf8');
    expect(buffer.push(chinese.subarray(0, 2))).toEqual([]);
    expect(buffer.push(chinese.subarray(2))).toEqual(['tail完成']);
  });

  it('does not leak timer or watcher when stop() is called while start() initial poll is in flight', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'events.jsonl');
    writeFileSync(filePath, '', 'utf8');
    const watcher = new JsonlWatcherAdapter({
      filePath,
      pollIntervalMs: 50,
      onEvent: () => undefined,
    });
    const startPromise = watcher.start();
    watcher.stop();
    await startPromise;
    // Internal timer & watcher must remain null after stop()
    expect((watcher as unknown as { timer: unknown }).timer).toBeNull();
    expect((watcher as unknown as { watcher: unknown }).watcher).toBeNull();
  });
});

describe('codex-notify.mjs payload hardening', () => {
  const scriptPath = resolve(process.cwd(), 'scripts/adapters/codex-notify.mjs');
  const runCli = (arg?: string) => spawnSync(
    process.execPath,
    arg === undefined ? [scriptPath] : [scriptPath, arg],
    { encoding: 'utf8', timeout: 5000 },
  );

  it('rejects empty, oversized, non-object, and prototype-polluting payloads via CLI', () => {
    expect(runCli().status).toBe(1);
    expect(runCli('').status).toBe(1);
    expect(runCli('null').status).toBe(1);
    expect(runCli('[]').status).toBe(1);

    const protoRes = runCli('{"__proto__":{"a":1}}');
    expect(protoRes.status).toBe(1);
    expect(protoRes.stderr).toContain('Forbidden key');

    const bigRes = runCli('{"x":"' + 'a'.repeat(65 * 1024) + '"}');
    expect(bigRes.status).toBe(1);
    expect(bigRes.stderr).toContain('64 KiB');

    // Non-matching event type exits cleanly without trying to send
    const skipRes = runCli('{"type":"other-event"}');
    expect(skipRes.status).toBe(0);
  });
});

describe('Win11 observer & tracker hardening', () => {
  it('decodes multi-byte Chinese UTF-8 split across DoubaoLogFileReader reads without corruption', () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'saman_frontend_2026-12-26.log');
    writeFileSync(logPath, '', 'utf8');

    const reader = new DoubaoLogFileReader();
    expect(reader.pollNewLines(dir)).toEqual({ available: true, lines: [] });

    // Write first half of a 3-byte Chinese UTF-8 character ('完' = E5 AE 8C)
    const fullLine = Buffer.from('["agent-finished"] {"agent_type":"main_agent","source":"ws","status":"dispatched","note":"已完成"}\n', 'utf8');
    const splitAt = fullLine.indexOf(0xe5) + 1; // right inside a 3-byte UTF-8 sequence
    appendFileSync(logPath, fullLine.subarray(0, splitAt));
    expect(reader.pollNewLines(dir)).toEqual({ available: true, lines: [] });

    appendFileSync(logPath, fullLine.subarray(splitAt));
    const res = reader.pollNewLines(dir);
    expect(res.available).toBe(true);
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]).toContain('"已完成"');
    expect(res.lines[0]).not.toContain('\uFFFD');
  });

  it('observes newest Antigravity conversations even when DB has >200 historical rows', async () => {
    const dir = makeTempDir();
    const agDb = join(dir, 'conversation_summaries.db');
    const inserts: string[] = [];
    for (let i = 1; i <= 210; i += 1) {
      inserts.push(`('conv-${i}', 'CASCADE_RUN_STATUS_IDLE', 0, 0, 0, '', ${1700000000000 + i})`);
    }
    const created = createSqliteDb(
      agDb,
      `CREATE TABLE conversation_summaries (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        not_fully_idle INTEGER,
        killed INTEGER,
        nesting_depth INTEGER,
        parent_conversation_id TEXT,
        updated_at INTEGER
      );
      INSERT INTO conversation_summaries VALUES ${inserts.join(',')};`,
    );
    if (!created) return;

    const events: AgentEvent[] = [];
    const observer = new Win11AgentObserver({
      paths: {
        codexDbPath: join(dir, 'missing-codex.db'),
        workbuddyDbPath: join(dir, 'missing-wb.db'),
        antigravityDbPath: agDb,
        doubaoLogDir: join(dir, 'missing-doubao'),
        wpnDbPath: join(dir, 'missing-wpn.db'),
      },
      onEvent: (ev) => events.push(ev),
      now: () => 1_766_700_000_000,
    });

    await observer.pollOnce();
    expect(events).toHaveLength(0);

    // Add conversation #211 (beyond row 200) running -> idle
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite') as { DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void } };
    const db = new mod.DatabaseSync(agDb);
    db.exec("INSERT INTO conversation_summaries VALUES ('conv-211', 'CASCADE_RUN_STATUS_RUNNING', 0, 0, 0, '', 1700000009999)");
    db.close();
    await observer.pollOnce();

    const db2 = new mod.DatabaseSync(agDb);
    db2.exec("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', updated_at = 1700000010000 WHERE id = 'conv-211'");
    db2.close();
    await observer.pollOnce();

    expect(events.some((e) => e.sessionId === 'antigravity-win-conv-211' && e.state === 'done')).toBe(true);
  });

  it('handles concurrent Python sqlite3 discovery without racing on first poll', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'test.sqlite');
    const created = createSqliteDb(dbPath, 'CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);');
    if (!created) return;

    const client = new ReadOnlySqliteClient({ preferPython: true });
    // Fire 4 concurrent queries before pythonPath is resolved
    const results = await Promise.all([
      client.query(dbPath, 'SELECT id FROM t'),
      client.query(dbPath, 'SELECT id FROM t'),
      client.query(dbPath, 'SELECT id FROM t'),
      client.query(dbPath, 'SELECT id FROM t'),
    ]);
    for (const rows of results) {
      expect(rows).toEqual([{ id: 1 }]);
    }
  });

  it('isolates onEvent errors per event and suppresses emission after stop()', async () => {
    const dir = makeTempDir();
    const logDir = join(dir, 'doubao');
    const logPath = join(logDir, 'saman_frontend_2026-12-26.log');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(logPath, '', 'utf8');

    const delivered: AgentEvent[] = [];
    let shouldThrowFirst = true;
    const observer = new Win11AgentObserver({
      paths: {
        codexDbPath: join(dir, 'm1.db'),
        workbuddyDbPath: join(dir, 'm2.db'),
        antigravityDbPath: join(dir, 'm3.db'),
        doubaoLogDir: logDir,
        wpnDbPath: join(dir, 'm4.db'),
      },
      onEvent: (ev) => {
        if (shouldThrowFirst) {
          shouldThrowFirst = false;
          throw new Error('simulated consumer crash');
        }
        delivered.push(ev);
      },
      now: () => 1_766_700_000_000,
    });

    await observer.pollOnce(); // baseline
    appendFileSync(
      logPath,
      [
        '["agent-finished"] {"agent_type":"main_agent","source":"ws","status":"dispatched","conversation_id":"c1","message_id":"m1"}',
        '["agent-finished"] {"agent_type":"main_agent","source":"ws","status":"dispatched","conversation_id":"c2","message_id":"m2"}',
        '',
      ].join('\n'),
      'utf8',
    );

    await observer.pollOnce();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].sessionId).toContain('c2');
    expect(observer.getStats().sources['doubao-work'].errors).toBe(1);

    // After stop(), no further events are emitted
    observer.stop();
    appendFileSync(
      logPath,
      '["agent-finished"] {"agent_type":"main_agent","source":"ws","status":"dispatched","conversation_id":"c3","message_id":"m3"}\n',
      'utf8',
    );
    await observer.pollOnce();
    expect(delivered).toHaveLength(1);
  });

  it('bounds CodexTurnTracker and GrokBotNotificationTracker internal state under >2000 entries', () => {
    const codex = new CodexTurnTracker();
    codex.poll([]);
    for (let i = 0; i < 2100; i += 1) {
      codex.poll([{ id: `t-${i}`, threadId: 'th', status: 'completed' }], 1000 + i);
    }
    expect((codex as unknown as { statusByKey: Map<string, string> }).statusByKey.size).toBeLessThanOrEqual(2000);

    const grok = new GrokBotNotificationTracker();
    grok.poll([]);
    for (let i = 1; i <= 2100; i += 1) {
      grok.poll([{ id: i, type: 'toast', arrivalTime: 1700000000000 + i, payloadText: '<toast>done</toast>' }], 1000 + i);
    }
    expect((grok as unknown as { seenIds: Set<number> }).seenIds.size).toBeLessThanOrEqual(2000);
  });
});
