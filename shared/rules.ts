import type { AgentState, AttentionMetrics, AttentionMode, SessionRecord } from './types';
import { isAttentionState, STATE_PRIORITY } from './view';

export const DEFAULT_NOTIFY_COOLDOWN_MS = 15_000;
export const DEFAULT_SNOOZE_MS = 15 * 60_000;

export const ATTENTION_MODE_LABELS: Record<AttentionMode, string> = {
  all: '全部提醒',
  critical_only: '仅紧急',
  dnd: '勿扰',
};

export const ATTENTION_MODE_DESCRIPTIONS: Record<AttentionMode, string> = {
  all: '审批、报错、提问与完成均提醒',
  critical_only: '专注模式：仅审批与报错弹窗提醒',
  dnd: '勿扰模式：暂停全部系统弹窗通知',
};

export function nextAttentionMode(mode: AttentionMode): AttentionMode {
  if (mode === 'all') return 'critical_only';
  if (mode === 'critical_only') return 'dnd';
  return 'all';
}

export function isCriticalState(state: AgentState): boolean {
  return state === 'waiting_approval' || state === 'error';
}

export function isNotifiableState(state: AgentState): boolean {
  return state === 'waiting_approval' || state === 'error' || state === 'waiting_input' || state === 'done';
}

export function isSnoozed(session: Pick<SessionRecord, 'snoozedUntil'>, now = Date.now()): boolean {
  return typeof session.snoozedUntil === 'number' && Number.isFinite(session.snoozedUntil) && session.snoozedUntil > now;
}

export function shouldWakeFromSnooze(previousState: AgentState | undefined, nextState: AgentState): boolean {
  if (!isAttentionState(nextState)) return true;
  if (!previousState) return isCriticalState(nextState);
  return STATE_PRIORITY[nextState] > STATE_PRIORITY[previousState];
}

export type NotificationDecisionReason =
  | 'ok'
  | 'not_accepted'
  | 'unchanged'
  | 'non_notifiable_state'
  | 'dnd'
  | 'focus_mode_filtered'
  | 'snoozed'
  | 'cooldown';

export interface NotificationDecision {
  notify: boolean;
  reason: NotificationDecisionReason;
}

export function evaluateNotification(input: {
  status: 'accepted' | 'duplicate' | 'stale';
  changed: boolean;
  session: SessionRecord;
  previousState?: AgentState;
  attentionMode: AttentionMode;
  lastNotifiedAt?: number;
  cooldownMs?: number;
  now?: number;
}): NotificationDecision {
  const {
    status,
    changed,
    session,
    previousState,
    attentionMode,
    lastNotifiedAt,
    cooldownMs = DEFAULT_NOTIFY_COOLDOWN_MS,
    now = Date.now(),
  } = input;

  if (status !== 'accepted') return { notify: false, reason: 'not_accepted' };
  if (!changed) return { notify: false, reason: 'unchanged' };
  if (!isNotifiableState(session.state)) return { notify: false, reason: 'non_notifiable_state' };
  if (attentionMode === 'dnd') return { notify: false, reason: 'dnd' };
  if (attentionMode === 'critical_only' && !isCriticalState(session.state)) {
    return { notify: false, reason: 'focus_mode_filtered' };
  }
  if (isSnoozed(session, now)) return { notify: false, reason: 'snoozed' };

  const isEscalatingToCritical = isCriticalState(session.state)
    && (!previousState || STATE_PRIORITY[session.state] > STATE_PRIORITY[previousState]);

  if (
    typeof lastNotifiedAt === 'number'
    && Number.isFinite(lastNotifiedAt)
    && now - lastNotifiedAt < cooldownMs
    && !isEscalatingToCritical
  ) {
    return { notify: false, reason: 'cooldown' };
  }

  return { notify: true, reason: 'ok' };
}

export function summarizeMetrics(metrics: AttentionMetrics): {
  avgWaitMs: number | null;
  focusSuccessRate: number | null;
} {
  const avgWaitMs = metrics.resolvedAttentions > 0
    ? Math.round(metrics.totalAttentionWaitMs / metrics.resolvedAttentions)
    : null;
  const focusSuccessRate = metrics.focusAttempts > 0
    ? Math.round((metrics.focusSuccesses / metrics.focusAttempts) * 100)
    : null;
  return { avgWaitMs, focusSuccessRate };
}
