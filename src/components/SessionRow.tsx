import type { CSSProperties } from 'react';
import { formatAgentName, formatDuration, isAttentionState, STATE_LABELS } from '../../shared/view';
import type { AgentState, SessionRecord } from '../../shared/types';

interface SessionRowProps {
  session: SessionRecord;
  now: number;
  busy: boolean;
  onFocus: (sessionId: string) => void;
  onDismiss: (sessionId: string) => void;
}

const STATE_CLASS: Record<AgentState, string> = {
  waiting_approval: 'approval',
  error: 'error',
  waiting_input: 'input',
  done: 'done',
  running: 'running',
  offline: 'offline',
};

export function SessionRow({ session, now, busy, onFocus, onDismiss }: SessionRowProps) {
  const stateClass = STATE_CLASS[session.state];
  const waiting = isAttentionState(session.state);
  const elapsed = waiting ? Math.max(0, now - Date.parse(session.occurredAt)) : 0;

  return (
    <article className={`session-row state-${stateClass}`} style={{ '--state-color': `var(--${stateClass})` } as CSSProperties}>
      <span className="session-rail" aria-hidden="true" />
      <div className="session-content">
        <div className="session-kicker">
          <span className="agent-name">{formatAgentName(session.agent)}</span>
          <span className="state-label">{STATE_LABELS[session.state]}</span>
        </div>
        <h3>{session.title}</h3>
        {session.summary && <p className="session-summary" title={session.summary}>{session.summary}</p>}
        <div className="session-actions">
          <span className="project-name">{session.project?.name ?? session.project?.path ?? '未命名项目'}</span>
          <button className="text-button dismiss-button" onClick={() => onDismiss(session.sessionId)} aria-label={`清除 ${session.title}`}>
            清除
          </button>
        </div>
      </div>
      <div className="session-side">
        {waiting && <time className="wait-time" dateTime={session.occurredAt}>{formatDuration(elapsed)}</time>}
        <button className="return-button" disabled={busy} onClick={() => onFocus(session.sessionId)}>
          {busy ? '正在打开' : '回到现场'}
        </button>
      </div>
    </article>
  );
}
