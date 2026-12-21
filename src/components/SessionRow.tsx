import { useState } from 'react';
import type { CSSProperties } from 'react';
import { DEFAULT_SNOOZE_MS, isSnoozed } from '../../shared/rules';
import { formatAgentName, formatDuration, isAttentionState, STATE_LABELS } from '../../shared/view';
import type { SessionRecord } from '../../shared/types';

const STATE_COLORS: Record<SessionRecord['state'], string> = {
  waiting_approval: 'var(--approval)',
  error: 'var(--error)',
  waiting_input: 'var(--input)',
  done: 'var(--done)',
  running: 'var(--running)',
  offline: 'var(--offline)',
};

export function SessionRow({
  session,
  now,
  busy,
  selected,
  onSelect,
  onFocus,
  onDismiss,
  onSnooze,
  onUnsnooze,
  onTogglePin,
}: {
  session: SessionRecord;
  now: number;
  busy: boolean;
  selected?: boolean;
  onSelect?: (sessionId: string) => void;
  onFocus: (sessionId: string) => void;
  onDismiss: (sessionId: string) => void;
  onSnooze?: (sessionId: string, durationMs: number) => void;
  onUnsnooze?: (sessionId: string) => void;
  onTogglePin?: (sessionId: string) => void;
}) {
  const [showTimeline, setShowTimeline] = useState(false);
  const elapsed = Math.max(0, now - Date.parse(session.occurredAt));
  const attention = isAttentionState(session.state);
  const snoozed = isSnoozed(session, now);
  const snoozeRemaining = snoozed && session.snoozedUntil ? Math.max(0, session.snoozedUntil - now) : 0;
  const history = session.history ?? [];

  return (
    <article
      className={`session-row ${attention ? 'is-attention' : ''} ${selected ? 'is-selected' : ''} ${snoozed ? 'is-snoozed' : ''}`}
      style={{ '--state-color': STATE_COLORS[session.state] } as CSSProperties}
      data-session-id={session.sessionId}
      onClick={() => onSelect?.(session.sessionId)}
    >
      <div className="session-rail" aria-hidden="true" />
      <div className="session-content">
        <div className="session-kicker">
          <span className="agent-name">{formatAgentName(session.agent)}</span>
          <span className="state-label">{STATE_LABELS[session.state]}</span>
          {session.pinned && <span className="pill-badge pin-badge">置顶</span>}
          {snoozed && <span className="pill-badge snooze-badge">稍后 {formatDuration(snoozeRemaining)}</span>}
        </div>
        <h3>{session.title}</h3>
        {session.summary && <p className="session-summary">{session.summary}</p>}
        <div className="session-actions">
          {session.project?.name && <span className="project-name">{session.project.name}</span>}
          <div className="row-mini-actions">
            {history.length > 1 && (
              <button
                className="text-button"
                aria-expanded={showTimeline}
                onClick={(event) => {
                  event.stopPropagation();
                  setShowTimeline((open) => !open);
                }}
              >
                {showTimeline ? '收起轨迹' : `轨迹(${history.length})`}
              </button>
            )}
            {attention && onTogglePin && (
              <button
                className="text-button"
                onClick={(event) => {
                  event.stopPropagation();
                  onTogglePin(session.sessionId);
                }}
              >
                {session.pinned ? '取消置顶' : '置顶'}
              </button>
            )}
            {attention && !snoozed && onSnooze && (
              <button
                className="text-button"
                onClick={(event) => {
                  event.stopPropagation();
                  onSnooze(session.sessionId, DEFAULT_SNOOZE_MS);
                }}
              >
                稍后15m
              </button>
            )}
            {snoozed && onUnsnooze && (
              <button
                className="text-button"
                onClick={(event) => {
                  event.stopPropagation();
                  onUnsnooze(session.sessionId);
                }}
              >
                立即恢复
              </button>
            )}
            <button
              className="text-button"
              onClick={(event) => {
                event.stopPropagation();
                onDismiss(session.sessionId);
              }}
            >
              忽略
            </button>
          </div>
        </div>

        {showTimeline && history.length > 0 && (
          <ol className="session-timeline" aria-label="状态迁移历史">
            {[...history].reverse().slice(0, 5).map((item) => (
              <li key={item.eventId}>
                <span className="timeline-state">{STATE_LABELS[item.state]}</span>
                <span className="timeline-title">{item.title}</span>
                <span className="timeline-age">{formatDuration(Math.max(0, now - Date.parse(item.occurredAt)))}前</span>
              </li>
            ))}
          </ol>
        )}
      </div>
      <div className="session-side">
        <span className="wait-time">{formatDuration(elapsed)}</span>
        <button
          className="return-button"
          disabled={busy}
          onClick={(event) => {
            event.stopPropagation();
            onFocus(session.sessionId);
          }}
        >
          {busy ? '正在切回…' : '回到现场'}
        </button>
      </div>
    </article>
  );
}
