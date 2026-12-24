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

export type QueueFilter = 'all' | 'attention' | 'running' | 'finished';

export function isAttentionState(state: AgentState): boolean {
  return state === 'waiting_approval' || state === 'waiting_input' || state === 'error';
}

function isSessionSnoozed(session: Pick<SessionRecord, 'snoozedUntil'>, now: number): boolean {
  return typeof session.snoozedUntil === 'number' && Number.isFinite(session.snoozedUntil) && session.snoozedUntil > now;
}

export function sortSessions(sessions: SessionRecord[]): SessionRecord[] {
  return [...sessions].sort((a, b) => {
    const priorityDifference = STATE_PRIORITY[b.state] - STATE_PRIORITY[a.state];
    if (priorityDifference !== 0) return priorityDifference;

    const pinnedDifference = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinnedDifference !== 0) return pinnedDifference;

    if (isAttentionState(a.state) && isAttentionState(b.state)) {
      return Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
    }

    return b.updatedAt - a.updatedAt;
  });
}

export function partitionSessions(sessions: SessionRecord[], now = Date.now()) {
  const sorted = sortSessions(sessions);
  const attention: SessionRecord[] = [];
  const snoozed: SessionRecord[] = [];
  const running: SessionRecord[] = [];
  const finished: SessionRecord[] = [];

  for (const session of sorted) {
    if (isAttentionState(session.state)) {
      if (isSessionSnoozed(session, now)) snoozed.push(session);
      else attention.push(session);
    } else if (session.state === 'running') {
      running.push(session);
    } else {
      finished.push(session);
    }
  }

  return { attention, snoozed, running, finished };
}

export function filterSessions(
  sessions: SessionRecord[],
  options: { query?: string; filter?: QueueFilter; now?: number } = {},
): SessionRecord[] {
  const { query = '', filter = 'all' } = options;
  const normalizedQuery = query.trim().toLowerCase();

  return sessions.filter((session) => {
    if (filter === 'attention' && !isAttentionState(session.state)) return false;
    if (filter === 'running' && session.state !== 'running') return false;
    if (filter === 'finished' && session.state !== 'done' && session.state !== 'offline') return false;

    if (!normalizedQuery) return true;
    const haystack = [
      session.agent,
      formatAgentName(session.agent),
      session.sessionId,
      session.title,
      session.summary ?? '',
      session.project?.name ?? '',
      STATE_LABELS[session.state],
    ].join(' ').toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export function getSnapshotCounts(snapshot: Pick<IslandSnapshot, 'sessions'>, now = Date.now()) {
  let running = 0;
  let attention = 0;
  let done = 0;

  for (const session of snapshot.sessions) {
    if (session.state === 'running') running += 1;
    else if (isAttentionState(session.state)) {
      if (!isSessionSnoozed(session, now)) attention += 1;
    } else if (session.state === 'done') {
      done += 1;
    }
  }

  return { running, attention, done };
}

export function getLongestWait(sessions: SessionRecord[], now = Date.now()): number | null {
  const timestamps = sessions
    .filter((session) => isAttentionState(session.state) && !isSessionSnoozed(session, now))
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
    'grok-bot': 'Grok Bot',
    antigravity: 'Antigravity',
  };
  return names[agent.toLowerCase()] ?? agent;
}

const GENERIC_DONE_TITLE_PATTERNS = [
  /^(已完成|做完了|任务已完成|一轮对话已完成|对话已完成|本轮已完成|运行完成|完成)$/i,
  /^(done|completed|finished|task completed|turn completed|title)$/i,
];

function isGenericDoneTitle(title: string, agentName: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return true;
  if (trimmed.toLowerCase() === agentName.toLowerCase()) return true;
  if (trimmed.includes(`${agentName} 做完了`) || trimmed.includes('有一个任务做完了')) return true;
  return GENERIC_DONE_TITLE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function clampShortTitle(title: string, maxChars = 36): string {
  const singleLine = title.replace(/\s+/g, ' ').trim();
  const chars = Array.from(singleLine);
  if (chars.length <= maxChars) return singleLine;
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export function formatNotificationContent(
  session: Pick<SessionRecord, 'agent' | 'state' | 'title' | 'summary'>,
): { title: string; body: string } {
  const agentName = formatAgentName(session.agent);
  if (session.state === 'done') {
    const title = `${agentName} 做完了`;
    const baseBody = `${agentName} 有一个任务做完了，得空的话可以去看一下`;
    const rawTitle = typeof session.title === 'string' ? session.title.trim() : '';
    if (!isGenericDoneTitle(rawTitle, agentName)) {
      const shortTitle = clampShortTitle(rawTitle);
      return {
        title,
        body: `${agentName} 有一个任务做完了（${shortTitle}），得空的话可以去看一下`,
      };
    }
    return { title, body: baseBody };
  }

  return {
    title: `${agentName} · ${STATE_LABELS[session.state]}`,
    body: session.summary ?? session.title,
  };
}
