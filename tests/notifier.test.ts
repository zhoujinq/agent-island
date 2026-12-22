import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdapterObservability } from '../electron/adapters/observability';
import {
  createSystemNotificationTransport,
  MainNotificationDispatcher,
  parseNotificationBridgeEnv,
} from '../electron/core/notifier';
import { startEventServer } from '../electron/core/server';
import { SessionStore } from '../electron/core/store';
import type { IngestResult } from '../electron/core/store';
import type { AgentState, AttentionMode, SessionRecord } from '../shared/types';

function makeSession(state: AgentState, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    eventId: 'ev-1',
    agent: 'claude-code',
    sessionId: 'sess-1',
    state,
    occurredAt: '2026-12-22T10:00:00.000Z',
    title: '需要审批',
    summary: '运行发布脚本',
    receivedAt: 0,
    updatedAt: 0,
    dismissed: false,
    ...overrides,
  };
}

function makeIngest(state: AgentState, overrides: Partial<IngestResult> = {}, sessionOverrides: Partial<SessionRecord> = {}): IngestResult {
  return {
    ok: true,
    status: 'accepted',
    changed: true,
    session: makeSession(state, sessionOverrides),
    ...overrides,
  } as IngestResult;
}

describe('parseNotificationBridgeEnv', () => {
  it('defaults to disabled when env is unset or falsy', () => {
    expect(parseNotificationBridgeEnv({})).toEqual({ enabled: false, dryRun: true });
    expect(parseNotificationBridgeEnv({ AGENT_ISLAND_NOTIFY_BRIDGE: '0' })).toEqual({ enabled: false, dryRun: true });
    expect(parseNotificationBridgeEnv({ AGENT_ISLAND_NOTIFY_BRIDGE: 'false' })).toEqual({ enabled: false, dryRun: true });
  });

  it('enables live or dry-run bridge via explicit env flags', () => {
    expect(parseNotificationBridgeEnv({ AGENT_ISLAND_NOTIFY_BRIDGE: '1' })).toEqual({ enabled: true, dryRun: false });
    expect(parseNotificationBridgeEnv({ AGENT_ISLAND_NOTIFY_BRIDGE: 'true' })).toEqual({ enabled: true, dryRun: false });
    expect(parseNotificationBridgeEnv({ AGENT_ISLAND_NOTIFY_BRIDGE: 'dry-run' })).toEqual({ enabled: true, dryRun: true });
    expect(parseNotificationBridgeEnv({
      AGENT_ISLAND_NOTIFY_BRIDGE: '1',
      AGENT_ISLAND_NOTIFY_BRIDGE_DRY_RUN: '1',
    })).toEqual({ enabled: true, dryRun: true });
    expect(parseNotificationBridgeEnv({
      AGENT_ISLAND_NOTIFY_BRIDGE: '1',
      AGENT_ISLAND_NOTIFY_BRIDGE_DRY_RUN: '0',
    })).toEqual({ enabled: true, dryRun: false });
  });
});

describe('createSystemNotificationTransport', () => {
  it('executes commands strictly without a shell and merges command env', async () => {
    const runner = vi.fn().mockResolvedValue(undefined);
    const transport = createSystemNotificationTransport(runner, { PATH: '/usr/bin' });
    await transport({
      platform: 'win32',
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive'],
      env: { AGENT_ISLAND_NOTIFY_TITLE: 'Safe Title', AGENT_ISLAND_NOTIFY_BODY: 'Safe Body' },
      shell: false,
    });

    expect(runner).toHaveBeenCalledTimes(1);
    const [file, args, options] = runner.mock.calls[0];
    expect(file).toBe('powershell.exe');
    expect(args).toEqual(['-NoProfile', '-NonInteractive']);
    expect(options.shell).toBe(false);
    expect(options.windowsHide).toBe(true);
    expect(options.env).toMatchObject({
      PATH: '/usr/bin',
      AGENT_ISLAND_NOTIFY_TITLE: 'Safe Title',
      AGENT_ISLAND_NOTIFY_BODY: 'Safe Body',
    });
  });
});

describe('MainNotificationDispatcher', () => {
  it('keeps Electron native notifications intact when bridge is disabled', async () => {
    let mode: AttentionMode = 'all';
    const show = vi.fn();
    const observability = new AdapterObservability();
    const dispatcher = new MainNotificationDispatcher({
      getAttentionMode: () => mode,
      bridgeEnabled: false,
      observability,
      native: { isSupported: () => true, show },
    });

    const first = await dispatcher.notify(makeIngest('waiting_approval'));
    expect(first).toMatchObject({ channel: 'native', dispatched: true, reason: 'ok' });
    expect(show).toHaveBeenCalledTimes(1);

    mode = 'dnd';
    const second = await dispatcher.notify(makeIngest('error', {}, { sessionId: 'sess-2' }));
    expect(second).toMatchObject({ channel: 'native', dispatched: false, reason: 'dnd' });
    expect(show).toHaveBeenCalledTimes(1);
    expect(observability.notificationBridgeStats(false)).toEqual({
      enabled: false,
      sent: 0,
      suppressed: 0,
      dryRun: 0,
    });
  });

  it('routes through NotificationBridge in dry-run and live modes with focus modes & 15s cooldown', async () => {
    let now = 2_000_000;
    let mode: AttentionMode = 'all';
    const transport = vi.fn().mockResolvedValue(undefined);
    const observability = new AdapterObservability();

    const live = new MainNotificationDispatcher({
      getAttentionMode: () => mode,
      bridgeEnabled: true,
      bridgeDryRun: false,
      bridgeTransport: transport,
      platform: 'linux',
      now: () => now,
      observability,
    });

    // 1. Accepted notifiable state in 'all' mode -> sent
    expect(await live.notify(makeIngest('waiting_input'))).toMatchObject({
      channel: 'bridge',
      dispatched: true,
      dryRun: false,
      reason: 'ok',
    });
    expect(transport).toHaveBeenCalledTimes(1);

    // 2. Within 15s cooldown for non-escalating state -> suppressed
    now += 5_000;
    expect(await live.notify(makeIngest('done', { previousState: 'waiting_input' }))).toMatchObject({
      channel: 'bridge',
      dispatched: false,
      reason: 'cooldown',
    });

    // 3. Critical escalation bypasses 15s cooldown -> sent
    expect(await live.notify(makeIngest('waiting_approval', { previousState: 'waiting_input' }))).toMatchObject({
      channel: 'bridge',
      dispatched: true,
      reason: 'ok',
    });
    expect(transport).toHaveBeenCalledTimes(2);

    // 4. Focus mode critical_only suppresses 'done', allows 'error'
    now += 16_000;
    mode = 'critical_only';
    expect(await live.notify(makeIngest('done', {}, { sessionId: 'sess-done' }))).toMatchObject({
      dispatched: false,
      reason: 'focus_mode_filtered',
    });
    expect(await live.notify(makeIngest('error', {}, { sessionId: 'sess-err' }))).toMatchObject({
      dispatched: true,
      reason: 'ok',
    });

    // 5. DND mode suppresses even critical states
    mode = 'dnd';
    expect(await live.notify(makeIngest('error', {}, { sessionId: 'sess-dnd' }))).toMatchObject({
      dispatched: false,
      reason: 'dnd',
    });

    expect(observability.notificationBridgeStats(true)).toEqual({
      enabled: true,
      sent: 3,
      suppressed: 3,
      dryRun: 0,
    });

    // Dry-run instance tracks dryRun separately from sent
    const dryObs = new AdapterObservability();
    const dry = new MainNotificationDispatcher({
      getAttentionMode: () => 'all',
      bridgeEnabled: true,
      bridgeDryRun: true,
      bridgeTransport: transport,
      platform: 'darwin',
      observability: dryObs,
    });
    expect(await dry.notify(makeIngest('waiting_approval'))).toMatchObject({
      channel: 'bridge',
      dispatched: true,
      dryRun: true,
      reason: 'ok',
    });
    expect(dryObs.notificationBridgeStats(true)).toEqual({
      enabled: true,
      sent: 0,
      suppressed: 0,
      dryRun: 1,
    });
  });
});

describe('/v1/stats notification_bridge exposure', () => {
  let server: Server | null = null;

  afterEach(async () => {
    if (server) {
      server.close();
      await once(server, 'close');
      server = null;
    }
  });

  it('exposes notification_bridge sent / suppressed / dryRun counts on GET /v1/stats', async () => {
    const token = 'bridge-stats-token-0123456789abcdef0123456789';
    let now = 5_000_000;
    const store = new SessionStore(undefined, () => now);
    const observability = new AdapterObservability();
    const transport = vi.fn().mockResolvedValue(undefined);
    const notifier = new MainNotificationDispatcher({
      getAttentionMode: () => store.snapshot().attentionMode,
      bridgeEnabled: true,
      bridgeDryRun: false,
      bridgeTransport: transport,
      platform: 'linux',
      now: () => now,
      observability,
    });

    server = startEventServer({
      config: { version: 1, port: 0, token },
      store,
      observability,
      notificationBridgeEnabled: true,
      onEvent: (res) => { void notifier.notify(res); },
    });
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // 1. waiting_approval -> sent (1)
    await fetch(`${baseUrl}/v1/events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        event_id: 'nb-1',
        agent: 'claude-code',
        session_id: 'nb-s1',
        state: 'waiting_approval',
        occurred_at: '2026-12-22T10:00:00.000Z',
        title: '等待审批',
      }),
    });

    // 2. Switch to dnd -> error suppressed (1)
    store.setAttentionMode('dnd');
    now += 20_000;
    await fetch(`${baseUrl}/v1/events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        event_id: 'nb-2',
        agent: 'claude-code',
        session_id: 'nb-s2',
        state: 'error',
        occurred_at: '2026-12-22T10:01:00.000Z',
        title: '执行出错',
      }),
    });

    // Wait a microtask tick for async notifier.notify to settle
    await new Promise((r) => setTimeout(r, 20));

    const statsRes = await fetch(`${baseUrl}/v1/stats`, { headers: { Authorization: `Bearer ${token}` } });
    expect(statsRes.status).toBe(200);
    const stats = await statsRes.json();
    expect(stats.notification_bridge).toEqual({
      enabled: true,
      sent: 1,
      suppressed: 1,
      dryRun: 0,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
