import { describe, expect, it, vi } from 'vitest';
import {
  buildNotificationCommand,
  NotificationBridge,
  sanitizeNotificationText,
} from '../electron/adapters/notifications';
import { AdapterObservability } from '../electron/adapters/observability';
import type { AgentState, SessionRecord } from '../shared/types';

const EVIL = '"; do shell script "touch /tmp/pwned"; $(rm -rf ~) `id` & calc.exe\n--urgency=critical';

function session(state: AgentState, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    eventId: 'e',
    agent: 'claude-code',
    sessionId: 's1',
    state,
    occurredAt: '2026-12-22T10:00:00.000Z',
    title: 'title',
    summary: 'summary',
    receivedAt: 0,
    updatedAt: 0,
    dismissed: false,
    ...overrides,
  };
}

describe('sanitizeNotificationText', () => {
  it('removes control characters and clamps length', () => {
    expect(sanitizeNotificationText('a\u0000b\nc\u202e\td', 100)).toBe('a b c d');
    expect(sanitizeNotificationText('x'.repeat(50), 10)).toHaveLength(10);
    expect(sanitizeNotificationText(undefined, 10)).toBe('');
  });
});

describe('buildNotificationCommand', () => {
  it('builds a macOS command that passes text as argv, never inside the script', () => {
    const command = buildNotificationCommand('darwin', EVIL, EVIL);
    expect(command.file).toBe('osascript');
    expect(command.shell).toBe(false);
    expect(command.args[0]).toBe('-e');
    expect(command.args[1]).not.toContain('pwned');
    expect(command.args[1]).toContain('item 2 of argv');
    expect(command.args[2]).toBe('--');
    expect(command.args[3]).not.toMatch(/[\n\u0000]/);
    expect(command.args[3]).toContain('do shell script');
  });

  it('builds a Linux command with -- to stop option parsing', () => {
    const command = buildNotificationCommand('linux', '--help', '-u critical');
    expect(command.file).toBe('notify-send');
    expect(command.args).toEqual(['--app-name=Agent Island', '--', '--help', '-u critical']);
  });

  it('builds a Windows toast command with text only in environment variables', () => {
    const command = buildNotificationCommand('win32', EVIL, 'body');
    expect(command.file).toBe('powershell.exe');
    const script = Buffer.from(command.args[command.args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
    expect(script).toContain('$env:AGENT_ISLAND_NOTIFY_TITLE');
    expect(script).not.toContain('pwned');
    expect(command.env.AGENT_ISLAND_NOTIFY_TITLE).not.toContain('\n');
    expect(command.env.AGENT_ISLAND_NOTIFY_BODY).toBe('body');
  });

  it('falls back to a default title and rejects unknown platforms', () => {
    expect(buildNotificationCommand('linux', '  ', 'b').args[2]).toBe('Agent Island');
    expect(() => buildNotificationCommand('freebsd' as never, 'a', 'b')).toThrow(/Unsupported/);
  });
});

describe('NotificationBridge', () => {
  it('defaults to dry-run and never calls a transport', async () => {
    const transport = vi.fn();
    const bridge = new NotificationBridge({ platform: 'linux', transport });
    const result = await bridge.dispatch({ status: 'accepted', changed: true, session: session('waiting_input'), attentionMode: 'all' });
    expect(result).toMatchObject({ dispatched: true, dryRun: true, reason: 'ok' });
    expect(transport).not.toHaveBeenCalled();
    expect(bridge.dispatchedCommands).toHaveLength(1);
  });

  it('applies the three attention modes', async () => {
    const dnd = new NotificationBridge({ platform: 'linux' });
    expect(await dnd.dispatch({ status: 'accepted', changed: true, session: session('error'), attentionMode: 'dnd' })).toMatchObject({ dispatched: false, reason: 'dnd' });
    const focus = new NotificationBridge({ platform: 'linux' });
    expect(await focus.dispatch({ status: 'accepted', changed: true, session: session('done'), attentionMode: 'critical_only' })).toMatchObject({ dispatched: false, reason: 'focus_mode_filtered' });
    expect(await focus.dispatch({ status: 'accepted', changed: true, session: session('waiting_approval'), attentionMode: 'critical_only' })).toMatchObject({ dispatched: true });
    const running = new NotificationBridge({ platform: 'linux' });
    expect(await running.dispatch({ status: 'accepted', changed: true, session: session('running'), attentionMode: 'all' })).toMatchObject({ dispatched: false, reason: 'non_notifiable_state' });
  });

  it('enforces the 15s cooldown but lets critical escalation through', async () => {
    let now = 1_000_000;
    const bridge = new NotificationBridge({ platform: 'darwin', now: () => now });
    expect((await bridge.dispatch({ status: 'accepted', changed: true, session: session('waiting_input'), attentionMode: 'all' })).dispatched).toBe(true);
    now += 5_000;
    expect(await bridge.dispatch({ status: 'accepted', changed: true, session: session('done'), previousState: 'waiting_input', attentionMode: 'all' })).toMatchObject({ dispatched: false, reason: 'cooldown' });
    expect(await bridge.dispatch({ status: 'accepted', changed: true, session: session('error'), previousState: 'done', attentionMode: 'all' })).toMatchObject({ dispatched: true });
    now += 16_000;
    expect((await bridge.dispatch({ status: 'accepted', changed: true, session: session('waiting_input'), previousState: 'error', attentionMode: 'all' })).dispatched).toBe(true);
  });

  it('skips duplicates, stale and snoozed sessions', async () => {
    const bridge = new NotificationBridge({ platform: 'linux' });
    expect(await bridge.dispatch({ status: 'duplicate', changed: false, session: session('error'), attentionMode: 'all' })).toMatchObject({ reason: 'not_accepted' });
    expect(await bridge.dispatch({ status: 'accepted', changed: false, session: session('error'), attentionMode: 'all' })).toMatchObject({ reason: 'unchanged' });
    expect(await bridge.dispatch({ status: 'accepted', changed: true, session: session('error', { snoozedUntil: Date.now() + 60_000 }), attentionMode: 'all' })).toMatchObject({ reason: 'snoozed' });
  });

  it('uses a pluggable transport when live and isolates transport failures', async () => {
    const transport = vi.fn();
    const observability = new AdapterObservability();
    const live = new NotificationBridge({ platform: 'win32', dryRun: false, transport, observability });
    const ok = await live.dispatch({ status: 'accepted', changed: true, session: session('error'), attentionMode: 'all' });
    expect(ok).toMatchObject({ dispatched: true, dryRun: false });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][0].file).toBe('powershell.exe');

    const failing = new NotificationBridge({ platform: 'win32', dryRun: false, transport: () => { throw new Error('boom'); } });
    expect(await failing.dispatch({ status: 'accepted', changed: true, session: session('error'), attentionMode: 'all' })).toMatchObject({ dispatched: false, reason: 'transport_error' });

    const noTransport = new NotificationBridge({ platform: 'win32', dryRun: false });
    expect(await noTransport.dispatch({ status: 'accepted', changed: true, session: session('error'), attentionMode: 'all' })).toMatchObject({ dispatched: false, reason: 'no_transport' });
    expect(observability.snapshot().notificationsDispatched).toBe(1);
  });

  it('rejects unsupported platforms at construction', () => {
    expect(() => new NotificationBridge({ platform: 'aix' as never })).toThrow(/Unsupported/);
  });
});
