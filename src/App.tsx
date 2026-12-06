import { useCallback, useEffect, useMemo, useState } from 'react';
import { createDemoSnapshot } from '../shared/demo';
import {
  formatAgentName,
  formatDuration,
  getLongestWait,
  getSnapshotCounts,
  isAttentionState,
  sortSessions,
  STATE_LABELS,
} from '../shared/view';
import type { IslandSnapshot, SessionRecord } from '../shared/types';
import { IslandMark } from './components/IslandMark';
import { SessionRow } from './components/SessionRow';

const EMPTY_SNAPSHOT: IslandSnapshot = { sessions: [], muted: false, updatedAt: Date.now() };

function IconButton({ label, onClick, children, pressed }: { label: string; onClick: () => void; children: React.ReactNode; pressed?: boolean }) {
  return <button className="icon-button" title={label} aria-label={label} aria-pressed={pressed} onClick={onClick}>{children}</button>;
}

export default function App() {
  const desktop = Boolean(window.agentIsland);
  const [snapshot, setSnapshot] = useState<IslandSnapshot>(() => desktop ? EMPTY_SNAPSHOT : createDemoSnapshot());
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [busySession, setBusySession] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!window.agentIsland) return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    window.agentIsland.getSnapshot()
      .then((value) => {
        if (!active) return;
        setSnapshot(value);
        unsubscribe = window.agentIsland?.onSnapshot(setSnapshot);
      })
      .catch(() => {
        if (active) setLoadError('无法读取本机 Agent 状态，请重启应用。');
      });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    if (!window.agentIsland) return;
    const sessionCount = snapshot.sessions.length;
    const height = expanded ? Math.min(660, Math.max(390, 230 + sessionCount * 94)) : 82;
    void window.agentIsland.resize(height);
  }, [expanded, snapshot.sessions.length]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const sessions = useMemo(() => sortSessions(snapshot.sessions), [snapshot.sessions]);
  const attention = sessions.filter((session) => isAttentionState(session.state));
  const running = sessions.filter((session) => session.state === 'running');
  const finished = sessions.filter((session) => session.state === 'done' || session.state === 'offline');
  const counts = getSnapshotCounts(snapshot);
  const longestWait = getLongestWait(sessions, now);
  const leadingSession = attention[0];

  const handleFocus = useCallback(async (sessionId: string) => {
    if (!window.agentIsland) {
      setToast('网页演示不控制本机窗口；桌面版会跳回来源终端、IDE 或项目目录。');
      return;
    }
    setBusySession(sessionId);
    try {
      const result = await window.agentIsland.focusSession(sessionId);
      setToast(result.message);
    } catch {
      setToast('回到现场失败，请检查来源窗口是否仍然存在。');
    } finally {
      setBusySession(null);
    }
  }, []);

  const handleDismiss = useCallback((sessionId: string) => {
    if (window.agentIsland) void window.agentIsland.dismiss(sessionId);
    else setSnapshot((current) => ({ ...current, sessions: current.sessions.filter((session) => session.sessionId !== sessionId) }));
  }, []);

  const clearFinished = useCallback(() => {
    if (window.agentIsland) void window.agentIsland.clearFinished();
    else setSnapshot((current) => ({
      ...current,
      sessions: current.sessions.filter((session) => session.state !== 'done' && session.state !== 'offline'),
    }));
  }, []);

  const toggleMuted = useCallback(() => {
    const next = !snapshot.muted;
    setSnapshot((current) => ({ ...current, muted: next }));
    if (window.agentIsland) void window.agentIsland.setMuted(next);
  }, [snapshot.muted]);

  const openConfig = useCallback(() => {
    if (window.agentIsland) void window.agentIsland.openConfig();
    else setToast('桌面版会在本机打开 config.json 所在目录。');
  }, []);

  const renderRows = (items: SessionRecord[]) => items.map((session) => (
    <SessionRow
      key={session.sessionId}
      session={session}
      now={now}
      busy={busySession === session.sessionId}
      onFocus={handleFocus}
      onDismiss={handleDismiss}
    />
  ));

  return (
    <main className={`island-shell ${expanded ? 'is-expanded' : ''}`}>
      <div className="drag-strip" aria-hidden="true" />
      <header className="island-bar">
        <button
          className="island-summary"
          data-testid="island-toggle"
          aria-expanded={expanded}
          aria-label={expanded ? '收起 Agent Island' : '展开 Agent Island'}
          onClick={() => setExpanded((value) => !value)}
        >
          <span className="mark-wrap"><IslandMark attention={counts.attention > 0} /></span>
          <span className="headline">
            <strong>{counts.attention > 0 ? `${counts.attention} 个 Agent 需要你` : sessions.length > 0 ? '没有待处理事项' : '等待 Agent 接入'}</strong>
            <span>{leadingSession ? `${formatAgentName(leadingSession.agent)} · ${leadingSession.title}` : running.length > 0 ? `${running.length} 个 Agent 正在运行` : '本机运行，不经过云端'}</span>
          </span>
          <span className="bar-metrics">
            <span><b>{counts.running}</b> 运行</span>
            {longestWait !== null && <span className="metric-wait">{formatDuration(longestWait)}</span>}
          </span>
          <svg className={`chevron ${expanded ? 'up' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
            <path d="m4 10 4-4 4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </header>

      {expanded && (
        <section className="island-detail" aria-label="Agent 值班队列">
          <div className="queue-toolbar">
            <span className="queue-title">值班队列 {!desktop && <em>网页演示</em>}</span>
            <div className="toolbar-actions">
              <IconButton label={snapshot.muted ? '开启通知' : '静音通知'} pressed={snapshot.muted} onClick={toggleMuted}>
                {snapshot.muted ? (
                  <svg viewBox="0 0 20 20"><path d="M4 8v4h3l4 3V5L7 8H4Zm10-2 4 8m0-8-4 8" /></svg>
                ) : (
                  <svg viewBox="0 0 20 20"><path d="M4 8v4h3l4 3V5L7 8H4Zm9-1c1.8 1.6 1.8 4.4 0 6m2-8c3 2.8 3 7.2 0 10" /></svg>
                )}
              </IconButton>
              <IconButton label="打开接入配置目录" onClick={openConfig}>
                <svg viewBox="0 0 20 20"><path d="M10 3v3m0 8v3M3 10h3m8 0h3M5 5l2 2m6 6 2 2m0-10-2 2m-6 6-2 2" /></svg>
              </IconButton>
              {desktop && (
                <IconButton label="隐藏到系统托盘" onClick={() => window.agentIsland?.hide()}>
                  <svg viewBox="0 0 20 20"><path d="M4 7h12v8H4zM7 4h6" /></svg>
                </IconButton>
              )}
            </div>
          </div>

          <div className="queue-scroll">
            {loadError && <div className="inline-error" role="alert">{loadError}</div>}
            {sessions.length === 0 && !loadError && (
              <div className="empty-state">
                <IslandMark />
                <h2>还没有 Agent 上报</h2>
                <p>接入 Claude Code、Codex，或用通用事件接口发送第一条状态。</p>
              </div>
            )}

            {attention.length > 0 && (
              <section className="queue-section">
                <div className="section-heading"><h2>需要处理</h2><span>{attention.length}</span></div>
                {renderRows(attention)}
              </section>
            )}

            {running.length > 0 && (
              <section className="queue-section compact-section">
                <div className="section-heading"><h2>正在运行</h2><span>{running.length}</span></div>
                {running.map((session) => (
                  <button className="running-row" key={session.sessionId} onClick={() => handleFocus(session.sessionId)}>
                    <span className="running-dot" />
                    <span className="running-agent">{formatAgentName(session.agent)}</span>
                    <span className="running-title">{session.title}</span>
                    <span className="running-state">{STATE_LABELS[session.state]}</span>
                  </button>
                ))}
              </section>
            )}

            {finished.length > 0 && (
              <section className="queue-section finished-section">
                <div className="section-heading"><h2>最近结束</h2><span>{finished.length}</span></div>
                {renderRows(finished)}
              </section>
            )}
          </div>

          <footer className="queue-footer">
            <span><i className={snapshot.muted ? 'muted' : ''} />{snapshot.muted ? '通知已静音' : '只在本机保存状态'}</span>
            {finished.length > 0 && <button className="text-button" onClick={clearFinished}>清空已结束</button>}
          </footer>
        </section>
      )}

      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  );
}
