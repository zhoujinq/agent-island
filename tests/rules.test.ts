import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NOTIFY_COOLDOWN_MS,
  evaluateNotification,
  isCriticalState,
  isSnoozed,
  nextAttentionMode,
  shouldWakeFromSnooze,
  summarizeMetrics,
} from '../shared/rules';
import { createEmptyMetrics } from '../shared/types';
import type { SessionRecord } from '../shared/types';

const now = Date.parse('2026-12-22T06:00:00.000Z');

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    eventId: 'ev-1',
    agent: 'claude-code',
    sessionId: 'sess-1',
    state: 'waiting_approval',
    occurredAt: new Date(now).toISOString(),
    title: '等待审批',
    receivedAt: now,
    updatedAt: now,
    dismissed: false,
    ...overrides,
  };
}

describe('attention rules engine', () => {
  it('cycles attention modes in deterministic order', () => {
    expect(nextAttentionMode('all')).toBe('critical_only');
    expect(nextAttentionMode('critical_only')).toBe('dnd');
    expect(nextAttentionMode('dnd')).toBe('all');
  });

  it('classifies critical states and snooze status accurately', () => {
    expect(isCriticalState('waiting_approval')).toBe(true);
    expect(isCriticalState('error')).toBe(true);
    expect(isCriticalState('waiting_input')).toBe(false);
    expect(isCriticalState('done')).toBe(false);

    expect(isSnoozed({ snoozedUntil: now + 1000 }, now)).toBe(true);
    expect(isSnoozed({ snoozedUntil: now }, now)).toBe(false);
    expect(isSnoozed({ snoozedUntil: now - 1000 }, now)).toBe(false);
    expect(isSnoozed({}, now)).toBe(false);
  });

  it('wakes snoozed sessions when escalating to a higher-priority state or leaving attention', () => {
    expect(shouldWakeFromSnooze('waiting_input', 'waiting_approval')).toBe(true);
    expect(shouldWakeFromSnooze('waiting_input', 'error')).toBe(true);
    expect(shouldWakeFromSnooze('error', 'waiting_approval')).toBe(true);
    expect(shouldWakeFromSnooze('waiting_approval', 'waiting_input')).toBe(false);
    expect(shouldWakeFromSnooze('waiting_input', 'waiting_input')).toBe(false);
    expect(shouldWakeFromSnooze('waiting_input', 'running')).toBe(true);
    expect(shouldWakeFromSnooze('waiting_input', 'done')).toBe(true);
  });

  it('evaluates notification decisions across modes, snooze, and cooldown', () => {
    const base = {
      status: 'accepted' as const,
      changed: true,
      session: makeSession({ state: 'waiting_input' }),
      previousState: 'running' as const,
      attentionMode: 'all' as const,
      now,
    };

    expect(evaluateNotification(base)).toEqual({ notify: true, reason: 'ok' });
    expect(evaluateNotification({ ...base, status: 'duplicate' })).toEqual({ notify: false, reason: 'not_accepted' });
    expect(evaluateNotification({ ...base, changed: false })).toEqual({ notify: false, reason: 'unchanged' });
    expect(evaluateNotification({ ...base, session: makeSession({ state: 'running' }) })).toEqual({
      notify: false,
      reason: 'non_notifiable_state',
    });
    expect(evaluateNotification({ ...base, attentionMode: 'dnd' })).toEqual({ notify: false, reason: 'dnd' });
    expect(evaluateNotification({ ...base, attentionMode: 'critical_only' })).toEqual({
      notify: false,
      reason: 'focus_mode_filtered',
    });
    expect(evaluateNotification({
      ...base,
      attentionMode: 'critical_only',
      session: makeSession({ state: 'waiting_approval' }),
    })).toEqual({ notify: true, reason: 'ok' });
    expect(evaluateNotification({
      ...base,
      session: makeSession({ state: 'waiting_approval', snoozedUntil: now + 60_000 }),
    })).toEqual({ notify: false, reason: 'snoozed' });
    expect(evaluateNotification({
      ...base,
      lastNotifiedAt: now - (DEFAULT_NOTIFY_COOLDOWN_MS - 1000),
    })).toEqual({ notify: false, reason: 'cooldown' });
    expect(evaluateNotification({
      ...base,
      lastNotifiedAt: now - DEFAULT_NOTIFY_COOLDOWN_MS,
    })).toEqual({ notify: true, reason: 'ok' });
  });

  it('allows critical escalation to bypass notification cooldown', () => {
    const decision = evaluateNotification({
      status: 'accepted',
      changed: true,
      session: makeSession({ state: 'waiting_approval' }),
      previousState: 'waiting_input',
      attentionMode: 'critical_only',
      lastNotifiedAt: now - 2000,
      now,
    });
    expect(decision).toEqual({ notify: true, reason: 'ok' });
  });

  it('summarizes attention wait and focus success metrics safely', () => {
    expect(summarizeMetrics(createEmptyMetrics())).toEqual({ avgWaitMs: null, focusSuccessRate: null });
    expect(summarizeMetrics({
      ...createEmptyMetrics(),
      resolvedAttentions: 4,
      totalAttentionWaitMs: 120_000,
      focusAttempts: 5,
      focusSuccesses: 4,
    })).toEqual({ avgWaitMs: 30_000, focusSuccessRate: 80 });
  });
});
