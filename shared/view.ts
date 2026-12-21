import type { AgentState, IslandSnapshot, SessionRecord } from './types';

export const STATE_LABELS: Record<AgentState, string> = {
  waiting_approval: '等待审批',
  error: '需要检查',
  waiting_input: '等待回答',
  done: '已完成',
  running: '运行中',
  offline: '状态未知',
};

export const STATE_PRIORITY: Record<AgentState, number> = {
  waiting_approval: 100,
  error: 90,
  waiting_input: 80,
  done: 60,
  running: 20,
  offline: 10,
};

export function isAttentionState(state: AgentState): boolean {
  return state === 'waiting_approval' || state === 'waiting_input' || state === 'error';
}

export function sortSessions(sessions: SessionRecord[]): SessionRecord[] {
  return [...sessions].sort((a, b) => {
    const priorityDifference = STATE_PRIORITY[b.state] - STATE_PRIORITY[a.state];
    if (priorityDifference !== 0) return priorityDifference;

    if (isAttentionState(a.state) && isAttentionState(b.state)) {
      return Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
    }

    return b.updatedAt - a.updatedAt;
  });
}

export function getSnapshotCounts(snapshot: IslandSnapshot) {
  return {
    running: snapshot.sessions.filter((session) => session.state === 'running').length,
    attention: snapshot.sessions.filter((session) => isAttentionState(session.state)).length,
    done: snapshot.sessions.filter((session) => session.state === 'done').length,
  };
}

export function getLongestWait(sessions: SessionRecord[], now = Date.now()): number | null {
  const timestamps = sessions
    .filter((session) => isAttentionState(session.state))
    .map((session) => Date.parse(session.occurredAt))
    .filter(Number.isFinite);

  if (timestamps.length === 0) return null;
  return Math.max(0, now - Math.min(...timestamps));
}

export function formatDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return '00:00';
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function formatAgentName(agent: string): string {
  const names: Record<string, string> = {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    'gemini-cli': 'Gemini CLI',
    opencode: 'OpenCode',
    'doubao-work': '豆包工作',
    workbuddy: 'WorkBuddy',
  };
  return names[agent] ?? agent;
}
