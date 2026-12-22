import { describe, expect, it } from 'vitest';
import { ADAPTER_SAMPLES, ADAPTER_SOURCES, mapAdapterPayload, stableHash } from '../shared/adapters';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');

function mapped(source: string, payload: unknown) {
  const result = mapAdapterPayload(source, payload, { now: NOW });
  if (!result.ok || result.status !== 'mapped') throw new Error(`expected mapped, got ${JSON.stringify(result)}`);
  return result;
}

describe('mapAdapterPayload presets', () => {
  it('maps every built-in sample', () => {
    expect(mapped('claude-code', ADAPTER_SAMPLES['claude-code'])).toMatchObject({ canonical: 'needs_attention', event: { state: 'waiting_approval', agent: 'claude-code' } });
    expect(mapped('codex', ADAPTER_SAMPLES.codex)).toMatchObject({ canonical: 'completed', event: { state: 'done', sessionId: 'codex-demo-01' } });
    expect(mapped('openclaw', ADAPTER_SAMPLES.openclaw)).toMatchObject({ canonical: 'needs_attention', event: { state: 'waiting_approval', agent: 'openclaw' } });
    expect(mapped('generic', ADAPTER_SAMPLES.generic)).toMatchObject({ canonical: 'needs_attention', event: { state: 'waiting_input' } });
    expect(ADAPTER_SOURCES).toHaveLength(4);
  });

  it.each([
    ['SessionStart', 'session_start', 'running'],
    ['UserPromptSubmit', 'tool_running', 'running'],
    ['PreToolUse', 'tool_running', 'running'],
    ['PostToolUse', 'tool_running', 'running'],
    ['PermissionRequest', 'needs_attention', 'waiting_approval'],
    ['Stop', 'completed', 'done'],
    ['SubagentStop', 'tool_running', 'running'],
    ['SessionEnd', 'session_end', 'offline'],
  ])('maps Claude hook %s', (hook, canonical, state) => {
    const result = mapped('claude-code', { hook_event_name: hook, session_id: 's1', cwd: '/workspace/demo' });
    expect(result.canonical).toBe(canonical);
    expect(result.event.state).toBe(state);
    expect(result.event.project?.name).toBe('demo');
  });

  it('distinguishes Claude approval notifications from questions', () => {
    expect(mapped('claude-code', { hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash' }).event.state).toBe('waiting_approval');
    expect(mapped('claude-code', { hook_event_name: 'Notification', message: 'Claude is waiting for your input' }).event.state).toBe('waiting_input');
  });

  it('uses stable Claude permission event ids from tool_use_id', () => {
    expect(mapped('claude-code', { hook_event_name: 'PermissionRequest', tool_use_id: 'toolu_1' }).event.eventId).toBe('claude:toolu_1:permission');
  });

  it('maps Codex events', () => {
    expect(mapped('codex', { type: 'agent-turn-complete', 'thread-id': 't', 'turn-id': 'u' }).event.eventId).toBe('codex:u');
    expect(mapped('codex', { type: 'exec_approval_request', 'thread-id': 't' })).toMatchObject({ canonical: 'needs_attention', event: { state: 'waiting_approval' } });
    expect(mapped('codex', { type: 'turn-failed' }).event.state).toBe('error');
    expect(mapped('codex', { type: 'session-start' }).canonical).toBe('session_start');
    expect(mapped('codex', { type: 'exec-command-begin' }).canonical).toBe('tool_running');
  });

  it('maps OpenClaw events', () => {
    expect(mapped('openclaw', { event: 'session.start', sessionKey: 'k' }).canonical).toBe('session_start');
    expect(mapped('openclaw', { event: 'tool.exec', sessionKey: 'k' }).canonical).toBe('tool_running');
    expect(mapped('openclaw', { event: 'agent.waiting_input', sessionKey: 'k' }).event.state).toBe('waiting_input');
    expect(mapped('openclaw', { event: 'run.completed', sessionKey: 'k' }).event.state).toBe('done');
    expect(mapped('openclaw', { event: 'run.error', sessionKey: 'k' }).event.state).toBe('error');
    expect(mapped('openclaw', { event: 'session.end', sessionKey: 'k' }).event.state).toBe('offline');
  });

  it('maps generic canonical kinds and aliases', () => {
    expect(mapped('generic', { kind: 'session_start', session_id: 'g' })).toMatchObject({ canonical: 'session_start', event: { state: 'running' } });
    expect(mapped('generic', { type: 'tool-running', session_id: 'g' }).canonical).toBe('tool_running');
    expect(mapped('generic', { event: 'waiting_approval', session_id: 'g' }).event.state).toBe('waiting_approval');
    expect(mapped('generic', { kind: 'failed', session_id: 'g' }).event.state).toBe('error');
    expect(mapped('generic', { kind: 'completed', session_id: 'g', agent: 'Bot-X' }).event.agent).toBe('bot-x');
  });

  it('strictly validates native protocol events on the generic source', () => {
    const native = {
      event_id: 'n1', agent: 'my-agent', session_id: 'n', state: 'done', occurred_at: '2026-12-22T10:00:00Z', title: 'ok',
    };
    expect(mapped('generic', native)).toMatchObject({ canonical: 'completed', wire: { event_id: 'n1', state: 'done' } });
    const bad = mapAdapterPayload('generic', { ...native, occurred_at: 'yesterday' }, { now: NOW });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]).toMatchObject({ path: 'occurred_at', code: 'invalid_timestamp' });
  });

  it('generates deterministic fallback ids and timestamps', () => {
    const a = mapped('generic', { kind: 'completed', session_id: 'g' });
    const b = mapped('generic', { kind: 'completed', session_id: 'g' });
    expect(a.event.eventId).toBe(b.event.eventId);
    expect(a.event.occurredAt).toBe(new Date(NOW).toISOString());
    expect(stableHash('abc')).toBe(stableHash('abc'));
  });

  it('ignores unknown vendor events instead of failing', () => {
    const result = mapAdapterPayload('claude-code', { hook_event_name: 'SomethingNew' }, { now: NOW });
    expect(result).toMatchObject({ ok: true, status: 'ignored' });
    expect(mapAdapterPayload('openclaw', { event: 'telemetry.ping' }, { now: NOW })).toMatchObject({ ok: true, status: 'ignored' });
  });

  it('rejects malformed payloads, unknown sources and pollution', () => {
    expect(mapAdapterPayload('claude-code', { session_id: 'x' }, { now: NOW })).toMatchObject({ ok: false });
    expect(mapAdapterPayload('generic', {}, { now: NOW })).toMatchObject({ ok: false });
    expect(mapAdapterPayload('claude-code', [1], { now: NOW })).toMatchObject({ ok: false });
    expect(mapAdapterPayload('unknown-agent', {}, { now: NOW })).toMatchObject({ ok: false, issues: [{ path: ':source' }] });
    expect(mapAdapterPayload('codex', JSON.parse('{"type":"agent-turn-complete","__proto__":{"a":1}}'), { now: NOW })).toMatchObject({ ok: false });
  });

  it('clips oversized vendor text instead of rejecting it', () => {
    const result = mapped('codex', { type: 'agent-turn-complete', 'last-assistant-message': 'x'.repeat(9000), 'thread-id': 't'.repeat(500) });
    expect(result.event.summary?.length).toBe(4000);
    expect(result.event.sessionId.length).toBe(240);
  });
});
