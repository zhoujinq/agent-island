import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createDemoSnapshot } from '../shared/demo';
import {
  ATTENTION_MODE_DESCRIPTIONS,
  ATTENTION_MODE_LABELS,
  DEFAULT_SNOOZE_MS,
  isSnoozed,
  nextAttentionMode,
  shouldWakeFromSnooze,
  summarizeMetrics,
} from '../shared/rules';
import {
  filterSessions,
  formatAgentName,
  formatDuration,
  getLongestWait,
  getSnapshotCounts,
  isAttentionState,
  partitionSessions,
  STATE_LABELS,
} from '../shared/view';
import type { QueueFilter } from '../shared/view';
import { createEmptyMetrics } from '../shared/types';
import type { AgentState, AttentionMode, IslandSnapshot, SessionRecord } from '../shared/types';
import { IslandMark } from './components/IslandMark';
import { SessionRow } from './components/SessionRow';
import { AdapterInspector } from './components/AdapterInspector';

const EMPTY_SNAPSHOT: IslandSnapshot = {
  sessions: [],
  muted: false,
  attentionMode: 'all',
  metrics: createEmptyMetrics(),
  updatedAt: Date.now(),
};

const DEMO_SCENARIOS: Array<{
  agent: string;
  sessionId: string;
  state: AgentState;
  title: string;
  summary: string;
  project: { name: string };
}> = [
  {
    agent: 'claude-code',
    sessionId: 'sim-claude-deploy',
    state: 'waiting_approval',
    title: '等待生产发布审批',
    summary: 'git push origin main && npm run build',
    project: { name: 'agent-island' },
  },
  {
    agent: 'codex',
    sessionId: 'sim-codex-migration',
    state: 'error',
    title: '类型检查失败',
    summary: 'shared/rules.ts: 2 处断言需要人工确认。',
    project: { name: 'event-protocol' },
  },
  {
    agent: 'doubao-work',
    sessionId: 'demo-doubao',
    state: 'waiting_input',
    title: '竞品数据抓完，请选择输出格式',
    summary: '生成 Markdown 对比表，还是直接写入看板 JSON？',
    project: { name: '市场调查' },
  },
  {
    agent: 'opencode',
    sessionId: 'demo-opencode',
    state: 'done',
    title: 'v0.2.0 发布说明已生成',
    summary: '已附带变更清单和回滚说明。',
    project: { name: 'agent-island' },
  },
];

function IconButton({
  label,
  onClick,
  children,
  pressed,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  pressed?: boolean;
}) {
  return (
    <button className="icon-button" title={label} aria-label={label} aria-pressed={pressed} onClick={onClick}>
      {children}
    </button>
  );
}

export default function App() {
  const desktop = Boolean(window.agentIsland);
  const [snapshot, setSnapshot] = useState<IslandSnapshot>(() => (desktop ? EMPTY_SNAPSHOT : createDemoSnapshot()));
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [busySession, setBusySession] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<QueueFilter>('all');
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [simPlaying, setSimPlaying] = useState(false);
  const simCursorRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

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
    const height = expanded ? Math.min(700, Math.max(430, 290 + sessionCount * 96)) : 82;
    void window.agentIsland.resize(height);
  }, [expanded, snapshot.sessions.length]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const applyDemoEvent = useCallback((scenario: (typeof DEMO_SCENARIOS)[number]) => {
    const timestamp = Date.now();
    const eventId = `sim-${timestamp}-${Math.random().toString(16).slice(2, 6)}`;
    const occurredAt = new Date(timestamp).toISOString();

    setSnapshot((current) => {
      const existing = current.sessions.find((item) => item.sessionId === scenario.sessionId);
      const history = [
        ...(existing?.history ?? []),
        {
          eventId,
          state: scenario.state,
          title: scenario.title,
          summary: scenario.summary,
          occurredAt,
          recordedAt: timestamp,
        },
      ].slice(-20);

      let snoozedUntil = existing?.snoozedUntil;
      if (typeof snoozedUntil === 'number' && (snoozedUntil <= timestamp || shouldWakeFromSnooze(existing?.state, scenario.state))) {
        snoozedUntil = undefined;
      }

      const nextRecord: SessionRecord = {
        eventId,
        agent: scenario.agent,
        sessionId: scenario.sessionId,
        state: scenario.state,
        occurredAt,
        title: scenario.title,
        summary: scenario.summary,
        project: scenario.project,
        receivedAt: existing?.receivedAt ?? timestamp,
        updatedAt: timestamp,
        dismissed: false,
        ...(existing?.pinned ? { pinned: true } : {}),
        ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
        history,
      };

      const resolved = existing && isAttentionState(existing.state) && !isAttentionState(scenario.state);
      const waitMs = resolved ? Math.max(0, timestamp - Date.parse(existing.occurredAt)) : 0;

      const others = current.sessions.filter((item) => item.sessionId !== scenario.sessionId);
      return {
        ...current,
        sessions: [nextRecord, ...others],
        metrics: {
          ...current.metrics,
          acceptedEvents: current.metrics.acceptedEvents + 1,
          resolvedAttentions: current.metrics.resolvedAttentions + (resolved ? 1 : 0),
          totalAttentionWaitMs: current.metrics.totalAttentionWaitMs + waitMs,
          maxAttentionWaitMs: Math.max(current.metrics.maxAttentionWaitMs, waitMs),
        },
        updatedAt: timestamp,
      };
    });

    setToast(`模拟事件：${formatAgentName(scenario.agent)} · ${STATE_LABELS[scenario.state]}`);
  }, []);

  useEffect(() => {
    if (desktop || !simPlaying) return;
    const timer = window.setInterval(() => {
      const scenario = DEMO_SCENARIOS[simCursorRef.current % DEMO_SCENARIOS.length];
      simCursorRef.current += 1;
      applyDemoEvent(scenario);
    }, 3500);
    return () => window.clearInterval(timer);
  }, [desktop, simPlaying, applyDemoEvent]);

  const filteredSessions = useMemo(
    () => filterSessions(snapshot.sessions, { query, filter, now }),
    [snapshot.sessions, query, filter, now],
  );
  const { attention, snoozed, running, finished } = useMemo(
    () => partitionSessions(filteredSessions, now),
    [filteredSessions, now],
  );
  const allPartitioned = useMemo(() => partitionSessions(snapshot.sessions, now), [snapshot.sessions, now]);
  const counts = useMemo(() => getSnapshotCounts(snapshot, now), [snapshot, now]);
  const longestWait = useMemo(() => getLongestWait(snapshot.sessions, now), [snapshot.sessions, now]);
  const leadingSession = allPartitioned.attention[0];
  const metricSummary = useMemo(() => summarizeMetrics(snapshot.metrics), [snapshot.metrics]);

  const navigableSessions = useMemo(
    () => [...attention, ...snoozed, ...running, ...finished],
    [attention, snoozed, running, finished],
  );

  const effectiveSelectedId = useMemo(() => {
    if (selectedSessionId && navigableSessions.some((item) => item.sessionId === selectedSessionId)) {
      return selectedSessionId;
    }
    return navigableSessions[0]?.sessionId ?? null;
  }, [selectedSessionId, navigableSessions]);

  const handleFocus = useCallback(async (sessionId: string) => {
    if (!window.agentIsland) {
      setSnapshot((current) => ({
        ...current,
        metrics: {
          ...current.metrics,
          focusAttempts: current.metrics.focusAttempts + 1,
          focusSuccesses: current.metrics.focusSuccesses + 1,
        },
      }));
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
    if (window.agentIsland) {
      void window.agentIsland.dismiss(sessionId);
      return;
    }
    const timestamp = Date.now();
    setSnapshot((current) => {
      const target = current.sessions.find((session) => session.sessionId === sessionId);
      const resolved = target && isAttentionState(target.state);
      const waitMs = resolved ? Math.max(0, timestamp - Date.parse(target.occurredAt)) : 0;
      return {
        ...current,
        sessions: current.sessions.filter((session) => session.sessionId !== sessionId),
        metrics: {
          ...current.metrics,
          resolvedAttentions: current.metrics.resolvedAttentions + (resolved ? 1 : 0),
          totalAttentionWaitMs: current.metrics.totalAttentionWaitMs + waitMs,
          maxAttentionWaitMs: Math.max(current.metrics.maxAttentionWaitMs, waitMs),
        },
      };
    });
  }, []);

  const handleSnooze = useCallback((sessionId: string, durationMs: number) => {
    if (window.agentIsland) {
      void window.agentIsland.snooze(sessionId, durationMs);
    } else {
      const until = Date.now() + durationMs;
      setSnapshot((current) => ({
        ...current,
        sessions: current.sessions.map((session) =>
          session.sessionId === sessionId ? { ...session, snoozedUntil: until, updatedAt: Date.now() } : session,
        ),
      }));
    }
    setToast('已移入“稍后处理”，到期或出现更紧急状态会自动唤醒。');
  }, []);

  const handleUnsnooze = useCallback((sessionId: string) => {
    if (window.agentIsland) {
      void window.agentIsland.unsnooze(sessionId);
    } else {
      setSnapshot((current) => ({
        ...current,
        sessions: current.sessions.map((session) => {
          if (session.sessionId !== sessionId) return session;
          const next = { ...session, updatedAt: Date.now() };
          delete next.snoozedUntil;
          return next;
        }),
      }));
    }
  }, []);

  const handleTogglePin = useCallback((sessionId: string) => {
    if (window.agentIsland) {
      void window.agentIsland.togglePin(sessionId);
    } else {
      setSnapshot((current) => ({
        ...current,
        sessions: current.sessions.map((session) => {
          if (session.sessionId !== sessionId) return session;
          const nextPinned = !session.pinned;
          const next = { ...session, updatedAt: Date.now(), ...(nextPinned ? { pinned: true } : {}) };
          if (!nextPinned) delete next.pinned;
          return next;
        }),
      }));
    }
  }, []);

  const clearFinished = useCallback(() => {
    if (window.agentIsland) void window.agentIsland.clearFinished();
    else {
      setSnapshot((current) => ({
        ...current,
        sessions: current.sessions.filter((session) => session.state !== 'done' && session.state !== 'offline'),
      }));
    }
  }, []);

  const cycleAttentionMode = useCallback(() => {
    const next: AttentionMode = nextAttentionMode(snapshot.attentionMode);
    setSnapshot((current) => ({ ...current, attentionMode: next, muted: next === 'dnd' }));
    if (window.agentIsland) void window.agentIsland.setAttentionMode(next);
    setToast(`提醒模式已切换：${ATTENTION_MODE_LABELS[next]}（${ATTENTION_MODE_DESCRIPTIONS[next]}）`);
  }, [snapshot.attentionMode]);

  const openConfig = useCallback(() => {
    if (window.agentIsland) void window.agentIsland.openConfig();
    else setToast('桌面版会在本机打开 config.json 所在目录。');
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inInput = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable));

      if (event.key === 'Escape') {
        if (inInput && query) {
          setQuery('');
          return;
        }
        if (inInput) {
          searchInputRef.current?.blur();
          return;
        }
        setExpanded(false);
        return;
      }

      if (inInput) return;

      if (!expanded && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        setExpanded(true);
        return;
      }

      if (!expanded) return;

      if (event.key === '/') {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (event.key === 'm') {
        event.preventDefault();
        cycleAttentionMode();
        return;
      }

      if (navigableSessions.length === 0) return;

      const currentIndex = navigableSessions.findIndex((item) => item.sessionId === effectiveSelectedId);
      if (event.key === 'j' || event.key === 'ArrowDown') {
        event.preventDefault();
        const nextIndex = (currentIndex + 1) % navigableSessions.length;
        setSelectedSessionId(navigableSessions[nextIndex].sessionId);
        return;
      }
      if (event.key === 'k' || event.key === 'ArrowUp') {
        event.preventDefault();
        const nextIndex = (currentIndex - 1 + navigableSessions.length) % navigableSessions.length;
        setSelectedSessionId(navigableSessions[nextIndex].sessionId);
        return;
      }

      const activeSession = navigableSessions[currentIndex];
      if (!activeSession) return;

      if (event.key === 'Enter') {
        event.preventDefault();
        void handleFocus(activeSession.sessionId);
      } else if (event.key === 'd' || event.key === 'Backspace') {
        event.preventDefault();
        handleDismiss(activeSession.sessionId);
      } else if (event.key === 's' && isAttentionState(activeSession.state)) {
        event.preventDefault();
        if (isSnoozed(activeSession, now)) handleUnsnooze(activeSession.sessionId);
        else handleSnooze(activeSession.sessionId, DEFAULT_SNOOZE_MS);
      } else if (event.key === 'p' && isAttentionState(activeSession.state)) {
        event.preventDefault();
        handleTogglePin(activeSession.sessionId);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    expanded,
    query,
    navigableSessions,
    effectiveSelectedId,
    now,
    cycleAttentionMode,
    handleFocus,
    handleDismiss,
    handleSnooze,
    handleUnsnooze,
    handleTogglePin,
  ]);

  const renderRows = (items: SessionRecord[]) => items.map((session) => (
    <SessionRow
      key={session.sessionId}
      session={session}
      now={now}
      busy={busySession === session.sessionId}
      selected={expanded && effectiveSelectedId === session.sessionId}
      onSelect={setSelectedSessionId}
      onFocus={handleFocus}
      onDismiss={handleDismiss}
      onSnooze={handleSnooze}
      onUnsnooze={handleUnsnooze}
      onTogglePin={handleTogglePin}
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
            <strong>
              {counts.attention > 0
                ? `${counts.attention} 个 Agent 需要你`
                : snapshot.sessions.length > 0
                  ? '没有待处理事项'
                  : '等待 Agent 接入'}
            </strong>
            <span>
              {leadingSession
                ? `${formatAgentName(leadingSession.agent)} · ${leadingSession.title}`
                : allPartitioned.running.length > 0
                  ? `${allPartitioned.running.length} 个 Agent 正在运行`
                  : '本机运行，不经过云端'}
            </span>
          </span>
          <span className="bar-metrics">
            <span><b>{counts.running}</b> 运行</span>
            {allPartitioned.snoozed.length > 0 && <span className="metric-snoozed"><b>{allPartitioned.snoozed.length}</b> 稍后</span>}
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
              <button
                className={`mode-pill mode-${snapshot.attentionMode}`}
                data-testid="attention-mode-toggle"
                title={ATTENTION_MODE_DESCRIPTIONS[snapshot.attentionMode]}
                onClick={cycleAttentionMode}
              >
                {ATTENTION_MODE_LABELS[snapshot.attentionMode]}
              </button>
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

          <div className="filter-bar">
            <div className="filter-tabs" role="tablist" aria-label="队列筛选">
              {([
                ['all', '全部'],
                ['attention', '待处理'],
                ['running', '运行中'],
                ['finished', '已结束'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  role="tab"
                  aria-selected={filter === key}
                  className={`filter-tab ${filter === key ? 'is-active' : ''}`}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <input
              ref={searchInputRef}
              className="filter-search"
              type="search"
              value={query}
              placeholder="/ 筛选 Agent 或项目"
              aria-label="筛选 Agent 或项目"
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>

          {!desktop && (
            <div className="sim-bar" aria-label="网页实时事件模拟器">
              <button
                className={`sim-button ${simPlaying ? 'is-active' : ''}`}
                data-testid="sim-stream-toggle"
                onClick={() => setSimPlaying((value) => !value)}
              >
                {simPlaying ? '暂停实时流' : '播放实时流'}
              </button>
              <button className="sim-button" data-testid="sim-add-approval" onClick={() => applyDemoEvent(DEMO_SCENARIOS[0])}>
                + 审批
              </button>
              <button className="sim-button" data-testid="sim-add-error" onClick={() => applyDemoEvent(DEMO_SCENARIOS[1])}>
                + 报错
              </button>
              <button
                className="sim-button"
                data-testid="sim-reset"
                onClick={() => {
                  setSimPlaying(false);
                  setQuery('');
                  setFilter('all');
                  setSnapshot(createDemoSnapshot());
                  setToast('已重置为初始 6 会话演示队列');
                }}
              >
                重置
              </button>
            </div>
          )}

          {!desktop && <AdapterInspector />}

          <div className="queue-scroll">
            {loadError && <div className="inline-error" role="alert">{loadError}</div>}
            {snapshot.sessions.length === 0 && !loadError && (
              <div className="empty-state">
                <IslandMark />
                <h2>还没有 Agent 上报</h2>
                <p>接入 Claude Code、Codex，或用通用事件接口发送第一条状态。</p>
              </div>
            )}

            {snapshot.sessions.length > 0 && navigableSessions.length === 0 && (
              <div className="empty-state">
                <h2>没有匹配的会话</h2>
                <p>按 Esc 清空筛选词，或切换上方状态标签。</p>
              </div>
            )}

            {attention.length > 0 && (
              <section className="queue-section">
                <div className="section-heading"><h2>需要处理</h2><span>{attention.length}</span></div>
                {renderRows(attention)}
              </section>
            )}

            {snoozed.length > 0 && (
              <section className="queue-section snoozed-section">
                <div className="section-heading"><h2>稍后处理</h2><span>{snoozed.length}</span></div>
                {renderRows(snoozed)}
              </section>
            )}

            {running.length > 0 && (
              <section className="queue-section compact-section">
                <div className="section-heading"><h2>正在运行</h2><span>{running.length}</span></div>
                {running.map((session) => (
                  <button
                    className={`running-row ${effectiveSelectedId === session.sessionId ? 'is-selected' : ''}`}
                    key={session.sessionId}
                    onClick={() => {
                      setSelectedSessionId(session.sessionId);
                      void handleFocus(session.sessionId);
                    }}
                  >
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
            <span title="j/k 选择 · Enter 回到现场 · s 稍后15m · p 置顶 · d 忽略 · m 切提醒模式 · / 搜索">
              <i className={snapshot.attentionMode === 'dnd' ? 'muted' : snapshot.attentionMode === 'critical_only' ? 'focus' : ''} />
              {metricSummary.avgWaitMs !== null ? `均等 ${formatDuration(metricSummary.avgWaitMs)}` : '只在本机保存'}
              {metricSummary.focusSuccessRate !== null ? ` · 跳回 ${metricSummary.focusSuccessRate}%` : ''}
            </span>
            {finished.length > 0 && <button className="text-button" onClick={clearFinished}>清空已结束</button>}
          </footer>
        </section>
      )}

      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  );
}
