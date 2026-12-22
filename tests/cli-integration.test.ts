import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonlWatcherAdapter } from '../electron/adapters/jsonl';
import { AdapterObservability } from '../electron/adapters/observability';
import { MainNotificationDispatcher } from '../electron/core/notifier';
import { startEventServer } from '../electron/core/server';
import { SessionStore } from '../electron/core/store';

const CLAUDE_HOOK_SCRIPT = resolve(process.cwd(), 'scripts/adapters/claude-hook.mjs');
const CLI_WRAPPER_SCRIPT = resolve(process.cwd(), 'scripts/adapters/cli-wrapper.mjs');
const TOKEN = 'cli-e2e-token-0123456789abcdef0123456789abcdef';

function runNode(args: string[], stdinText?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', rejectPromise);
    child.on('close', (code) => resolvePromise({ status: code, stdout, stderr }));
    if (stdinText !== undefined) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

describe('v0.4.0 CLI adapters end-to-end integration', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let store: SessionStore;
  let observability: AdapterObservability;
  let notifier: MainNotificationDispatcher;
  let transport: ReturnType<typeof vi.fn>;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'agent-island-cli-e2e-'));
    store = new SessionStore(undefined, () => Date.now());
    observability = new AdapterObservability();
    transport = vi.fn().mockResolvedValue(undefined);
    notifier = new MainNotificationDispatcher({
      getAttentionMode: () => store.snapshot().attentionMode,
      bridgeEnabled: true,
      bridgeDryRun: false,
      bridgeTransport: transport,
      platform: 'linux',
      observability,
    });
    server = startEventServer({
      config: { version: 1, port: 0, token: TOKEN },
      store,
      observability,
      notificationBridgeEnabled: true,
      onEvent: (res) => { void notifier.notify(res); },
    });
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    server.close();
    await once(server, 'close');
    rmSync(tempDir, { recursive: true, force: true });
  });

  const authHeaders = { Authorization: `Bearer ${TOKEN}` };

  it('delivers real Claude Code hook stdin JSON to /v1/adapters/claude-code and transitions session state', async () => {
    const startRun = await runNode([
      CLAUDE_HOOK_SCRIPT,
      '--port', String(port),
      '--token', TOKEN,
    ], JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: 'claude-e2e-01',
        cwd: '/workspace/demo-repo',
    }));
    expect(startRun.status).toBe(0);

    const permRun = await runNode([
      CLAUDE_HOOK_SCRIPT,
      '--port', String(port),
      '--token', TOKEN,
    ], JSON.stringify({
        hook_event_name: 'PermissionRequest',
        session_id: 'claude-e2e-01',
        tool_name: 'Bash',
        tool_use_id: 'toolu_e2e_01',
        message: 'npm test',
        cwd: '/workspace/demo-repo',
    }));
    expect(permRun.status).toBe(0);

    await new Promise((r) => setTimeout(r, 25));

    const sessionsBody = await (await fetch(`${baseUrl}/v1/sessions`, { headers: authHeaders })).json();
    expect(sessionsBody.ok).toBe(true);
    expect(sessionsBody.counts).toMatchObject({ attention: 1, running: 0, done: 0 });
    expect(sessionsBody.sessions[0]).toMatchObject({
      agent: 'claude-code',
      sessionId: 'claude-e2e-01',
      state: 'waiting_approval',
    });

    const statsBody = await (await fetch(`${baseUrl}/v1/stats`, { headers: authHeaders })).json();
    expect(statsBody.adapters.adapterAcceptedEvents).toBe(2);
    // SessionStart (running -> suppressed) + PermissionRequest (waiting_approval -> sent)
    expect(statsBody.notification_bridge).toEqual({
      enabled: true,
      sent: 1,
      suppressed: 1,
      dryRun: 0,
    });
  });

  it('rejects prototype-pollution payloads in claude-hook.mjs before network delivery', async () => {
    const poisoned = await runNode([
      CLAUDE_HOOK_SCRIPT,
      '--port', String(port),
      '--token', TOKEN,
    ], '{"hook_event_name":"Stop","__proto__":{"polluted":true}}');
    expect(poisoned.status).toBe(1);
    expect(poisoned.stderr).toContain('Forbidden key');
  });

  it('wraps a succeeding CLI command (session_start -> completed) and preserves exit code 0', async () => {
    const run = await runNode([
      CLI_WRAPPER_SCRIPT,
      '--agent', 'doubao-cli',
      '--session', 'doubao-ok-01',
      '--title', '执行样例构建',
      '--port', String(port),
      '--token', TOKEN,
      '--strict',
      '--',
      process.execPath, '-e', 'process.exit(0)',
    ]);

    expect(run.status).toBe(0);
    await new Promise((r) => setTimeout(r, 25));

    const sessionsBody = await (await fetch(`${baseUrl}/v1/sessions`, { headers: authHeaders })).json();
    expect(sessionsBody.sessions).toHaveLength(1);
    expect(sessionsBody.sessions[0]).toMatchObject({
      agent: 'doubao-cli',
      sessionId: 'doubao-ok-01',
      state: 'done',
      title: '执行样例构建',
    });
    expect(sessionsBody.sessions[0].history.map((h: { state: string }) => h.state)).toEqual(['running', 'done']);

    const statsBody = await (await fetch(`${baseUrl}/v1/stats`, { headers: authHeaders })).json();
    expect(statsBody.adapters.adapterAcceptedEvents).toBe(2);
    expect(statsBody.notification_bridge.sent).toBe(1);
  });

  it('wraps a failing CLI command (session_start -> error), preserves exit code, and never interprets shell metacharacters', async () => {
    const markerFile = join(tempDir, 'should-not-exist');
    const run = await runNode([
      CLI_WRAPPER_SCRIPT,
      '--agent', 'doubao-cli',
      '--session', 'doubao-fail-01',
      '--title', '失败任务校验',
      '--port', String(port),
      '--token', TOKEN,
      '--strict',
      '--',
      process.execPath,
      '-e',
      'process.exit(3)',
      `$(touch ${markerFile})`,
      '; echo injected',
    ]);

    expect(run.status).toBe(3);
    await new Promise((r) => setTimeout(r, 25));

    const sessionsBody = await (await fetch(`${baseUrl}/v1/sessions`, { headers: authHeaders })).json();
    const failSession = sessionsBody.sessions.find((s: { sessionId: string }) => s.sessionId === 'doubao-fail-01');
    expect(failSession).toMatchObject({
      agent: 'doubao-cli',
      state: 'error',
    });
    expect(failSession.summary).toContain('exit 3');
    // Verify shell metacharacter was NOT executed
    expect(() => readFileSync(markerFile)).toThrow();
  });

  it('streams both claude-hook.mjs and cli-wrapper.mjs through JSONL into JsonlWatcherAdapter', async () => {
    const claudeLog = join(tempDir, 'claude.jsonl');
    const genericLog = join(tempDir, 'generic.jsonl');

    const hookRun = await runNode([
      CLAUDE_HOOK_SCRIPT,
      '--jsonl', claudeLog,
    ], JSON.stringify({
        hook_event_name: 'Stop',
        session_id: 'claude-jsonl-01',
        last_assistant_message: 'Done via JSONL',
    }));
    expect(hookRun.status).toBe(0);

    const wrapRun = await runNode([
      CLI_WRAPPER_SCRIPT,
      '--agent', 'doubao-cli',
      '--session', 'doubao-jsonl-01',
      '--title', 'JSONL 任务',
      '--jsonl', genericLog,
      '--strict',
      '--',
      process.execPath, '-e', 'process.exit(0)',
    ]);
    expect(wrapRun.status).toBe(0);

    const localStore = new SessionStore(undefined, () => Date.now());
    const localObs = new AdapterObservability();

    const ingestAdapterEvent = (event: {
      eventId: string;
      agent: string;
      sessionId: string;
      state: string;
      occurredAt: string;
      title: string;
      summary?: string;
    }) => {
      localStore.ingest({
        event_id: event.eventId,
        agent: event.agent,
        session_id: event.sessionId,
        state: event.state,
        occurred_at: event.occurredAt,
        title: event.title,
        summary: event.summary,
      });
    };

    const claudeWatcher = new JsonlWatcherAdapter({
      filePath: claudeLog,
      source: 'claude-code',
      observability: localObs,
      onEvent: ingestAdapterEvent,
    });
    const genericWatcher = new JsonlWatcherAdapter({
      filePath: genericLog,
      source: 'generic',
      observability: localObs,
      onEvent: ingestAdapterEvent,
    });

    await claudeWatcher.start();
    await genericWatcher.start();
    claudeWatcher.stop();
    genericWatcher.stop();

    const snap = localStore.snapshot();
    expect(snap.sessions.find((s) => s.sessionId === 'claude-jsonl-01')).toMatchObject({
      agent: 'claude-code',
      state: 'done',
    });
    expect(snap.sessions.find((s) => s.sessionId === 'doubao-jsonl-01')).toMatchObject({
      agent: 'doubao-cli',
      state: 'done',
    });
    expect(localObs.snapshot().jsonlLinesRead).toBe(3);
  });
});
