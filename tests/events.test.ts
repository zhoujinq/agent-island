import { describe, expect, it } from 'vitest';
import { normalizeEvent } from '../electron/core/events';

const validEvent = {
  event_id: 'event-1',
  agent: 'Claude-Code',
  session_id: 'session-1',
  state: 'waiting_approval',
  occurred_at: '2026-12-06T02:00:00.000Z',
  title: '等待审批',
  summary: 'npm test',
  project: { name: 'agent-island', path: 'D:\\projects\\agent-island' },
  source: { kind: 'windows-terminal', process_id: 1234 },
};

describe('normalizeEvent', () => {
  it('normalizes the public snake_case event contract', () => {
    const result = normalizeEvent(validEvent);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.event.agent).toBe('claude-code');
      expect(result.event.eventId).toBe('event-1');
      expect(result.event.source?.processId).toBe(1234);
      expect(result.event.occurredAt).toBe(validEvent.occurred_at);
    }
  });

  it.each([
    [{ ...validEvent, state: 'thinking' }, 'state'],
    [{ ...validEvent, event_id: '' }, 'event_id'],
    [{ ...validEvent, occurred_at: 'not-a-date' }, 'occurred_at'],
    [{ ...validEvent, source: { process_id: -1 } }, 'process_id'],
  ])('rejects invalid input without guessing', (input, field) => {
    const result = normalizeEvent(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(field);
  });

  it('accepts internal camelCase events used by the demo driver', () => {
    const result = normalizeEvent({
      ...validEvent,
      eventId: 'camel-1',
      sessionId: 'camel-session',
      occurredAt: validEvent.occurred_at,
      source: { kind: 'cursor', processId: 42 },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.event.source?.processId).toBe(42);
  });
});
