import { describe, expect, it } from 'vitest';
import { findForbiddenKey, safeJsonParse, validateEventStrict, validateIsoTimestamp } from '../shared/protocol';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');

const valid = {
  event_id: 'evt-1',
  agent: 'Claude-Code',
  session_id: 'sess-1',
  state: 'waiting_approval',
  occurred_at: '2026-12-22T10:00:00+08:00',
  title: '等待审批',
  summary: 'npm test\nsecond line',
  project: { name: 'demo', path: '/workspace/demo' },
  source: { kind: 'vscode', process_id: 42 },
};

function codes(result: ReturnType<typeof validateEventStrict>): string[] {
  return result.ok ? [] : result.issues.map((issue) => `${issue.path}:${issue.code}`);
}

describe('validateEventStrict', () => {
  it('accepts a valid event and normalizes it', () => {
    const result = validateEventStrict(valid, { now: NOW });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.event.agent).toBe('claude-code');
      expect(result.event.occurredAt).toBe('2026-12-22T02:00:00.000Z');
      expect(result.event.source?.processId).toBe(42);
    }
  });

  it('accepts camelCase aliases', () => {
    const result = validateEventStrict({
      eventId: 'e', agent: 'a', sessionId: 's', state: 'running', occurredAt: '2026-12-22T01:00:00Z', title: 't',
    }, { now: NOW });
    expect(result.ok).toBe(true);
  });

  it('rejects non-objects with a structured issue', () => {
    for (const value of [null, [], 'x', 3]) {
      const result = validateEventStrict(value, { now: NOW });
      expect(result.ok).toBe(false);
      expect(codes(result)).toEqual(['$:not_object']);
    }
  });

  it('collects every missing or mistyped field', () => {
    const result = validateEventStrict({ agent: 5, state: 'paused' }, { now: NOW });
    expect(codes(result)).toEqual([
      'event_id:required',
      'agent:type',
      'session_id:required',
      'title:required',
      'state:enum',
      'occurred_at:required',
    ]);
  });

  it('enforces length boundaries', () => {
    const result = validateEventStrict({ ...valid, title: 'x'.repeat(241), event_id: 'e'.repeat(161) }, { now: NOW });
    expect(codes(result)).toEqual(['event_id:too_long', 'title:too_long']);
    expect(validateEventStrict({ ...valid, title: 'x'.repeat(240) }, { now: NOW }).ok).toBe(true);
  });

  it('rejects empty strings and control characters in identifiers', () => {
    expect(codes(validateEventStrict({ ...valid, session_id: '   ' }, { now: NOW }))).toEqual(['session_id:empty']);
    expect(codes(validateEventStrict({ ...valid, event_id: 'a\u0000b' }, { now: NOW }))).toEqual(['event_id:type']);
  });

  it('rejects prototype pollution keys at any depth', () => {
    const polluted = JSON.parse('{"event_id":"e","agent":"a","session_id":"s","state":"running","occurred_at":"2026-12-22T01:00:00Z","title":"t","project":{"__proto__":{"polluted":true}}}');
    const result = validateEventStrict(polluted, { now: NOW });
    expect(codes(result)).toEqual(['$.project.__proto__:forbidden_key']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(findForbiddenKey({ a: [{ constructor: 1 }] })).toBe('$.a[0].constructor');
    expect(findForbiddenKey(JSON.parse('{"prototype":{}}'))).toBe('$.prototype');
  });

  it('rejects overly nested payloads', () => {
    let nested: Record<string, unknown> = {};
    const root = nested;
    for (let i = 0; i < 12; i += 1) {
      const next: Record<string, unknown> = {};
      nested.child = next;
      nested = next;
    }
    expect(findForbiddenKey(root)).toMatch(/too deep/);
  });

  it.each([
    ['2026-12-22 10:00:00', 'format'],
    ['2026-12-22T10:00:00', 'missing timezone'],
    ['2026-02-30T10:00:00Z', 'impossible date'],
    ['2026-13-01T10:00:00Z', 'bad month'],
    ['2026-12-22T25:00:00Z', 'bad hour'],
    ['1999-12-31T23:59:59Z', 'too old'],
    ['2027-06-01T00:00:00Z', 'far future'],
    ['2026-12-22T10:00:00+25:00', 'bad offset'],
    ['yesterday', 'garbage'],
  ])('rejects invalid timestamp %s (%s)', (value) => {
    const result = validateEventStrict({ ...valid, occurred_at: value }, { now: NOW });
    expect(codes(result)).toEqual(['occurred_at:invalid_timestamp']);
  });

  it('rejects numeric timestamps', () => {
    expect(codes(validateEventStrict({ ...valid, occurred_at: 1766400000000 }, { now: NOW }))).toEqual(['occurred_at:type']);
    expect(validateIsoTimestamp('2026-12-22T23:00:00Z', NOW).ok).toBe(true);
  });

  it('validates source and project shapes', () => {
    expect(codes(validateEventStrict({ ...valid, source: { kind: 'browser' } }, { now: NOW }))).toEqual(['source.kind:enum']);
    expect(codes(validateEventStrict({ ...valid, source: { kind: 'vscode', process_id: -1 } }, { now: NOW }))).toEqual(['source.process_id:range']);
    expect(codes(validateEventStrict({ ...valid, source: { kind: 'vscode', process_id: 1.5 } }, { now: NOW }))).toEqual(['source.process_id:range']);
    expect(codes(validateEventStrict({ ...valid, project: 'demo' }, { now: NOW }))).toEqual(['project:type']);
    expect(codes(validateEventStrict({ ...valid, source: [] }, { now: NOW }))).toEqual(['source:type']);
  });
});

describe('safeJsonParse', () => {
  it('parses valid JSON and reports malformed JSON', () => {
    expect(safeJsonParse('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(safeJsonParse('{')).toEqual({ ok: false, error: 'Malformed JSON' });
  });

  it('rejects polluted JSON text', () => {
    const result = safeJsonParse('{"__proto__":{"x":1}}');
    expect(result.ok).toBe(false);
  });
});
