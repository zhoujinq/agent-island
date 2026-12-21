import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { shouldWakeFromSnooze } from '../../shared/rules';
import { isAttentionState, sortSessions } from '../../shared/view';
import { createEmptyMetrics, isAgentState, isAttentionMode } from '../../shared/types';
import type {
  AgentState,
  AttentionMetrics,
  AttentionMode,
  IslandSnapshot,
  SessionRecord,
  SessionTransition,
} from '../../shared/types';
import { normalizeEvent } from './events';

const MAX_HISTORY_PER_SESSION = 20;

export type IngestResult =
  | {
      ok: true;
      status: 'accepted' | 'duplicate' | 'stale';
      session?: SessionRecord;
      previousState?: AgentState;
      changed: boolean;
    }
  | {
      ok: false;
      error: string;
      status?: undefined;
      session?: undefined;
      previousState?: undefined;
      changed?: undefined;
    };

interface PersistedStore {
  version: 1 | 2;
  muted: boolean;
  attentionMode?: AttentionMode;
  metrics?: Partial<AttentionMetrics>;
  recentEventIds: string[];
  sessions: SessionRecord[];
}

function isTransition(value: unknown): value is SessionTransition {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<SessionTransition>;
  return typeof candidate.eventId === 'string'
    && candidate.eventId.length > 0
    && isAgentState(candidate.state)
    && typeof candidate.title === 'string'
    && typeof candidate.occurredAt === 'string'
    && Number.isFinite(Date.parse(candidate.occurredAt))
    && typeof candidate.recordedAt === 'number'
    && Number.isFinite(candidate.recordedAt);
}

function isSessionRecord(value: unknown): value is SessionRecord {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<SessionRecord>;
  return typeof candidate.eventId === 'string'
    && candidate.eventId.length > 0
    && typeof candidate.sessionId === 'string'
    && candidate.sessionId.length > 0
    && typeof candidate.agent === 'string'
    && candidate.agent.length > 0
    && isAgentState(candidate.state)
    && typeof candidate.title === 'string'
    && typeof candidate.occurredAt === 'string'
    && Number.isFinite(Date.parse(candidate.occurredAt))
    && typeof candidate.receivedAt === 'number'
    && Number.isFinite(candidate.receivedAt)
    && typeof candidate.updatedAt === 'number'
    && Number.isFinite(candidate.updatedAt)
    && typeof candidate.dismissed === 'boolean';
}

function sanitizeMetrics(raw: Partial<AttentionMetrics> | undefined): AttentionMetrics {
  const base = createEmptyMetrics();
  if (!raw || typeof raw !== 'object') return base;
  const pick = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
  return {
    acceptedEvents: pick(raw.acceptedEvents),
    duplicateEvents: pick(raw.duplicateEvents),
    staleEvents: pick(raw.staleEvents),
    resolvedAttentions: pick(raw.resolvedAttentions),
    totalAttentionWaitMs: pick(raw.totalAttentionWaitMs),
    maxAttentionWaitMs: pick(raw.maxAttentionWaitMs),
    focusAttempts: pick(raw.focusAttempts),
    focusSuccesses: pick(raw.focusSuccesses),
  };
}

export class SessionStore {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly recentEventIds: string[] = [];
  private readonly recentEventSet = new Set<string>();
  private readonly listeners = new Set<(snapshot: IslandSnapshot) => void>();
  private attentionMode: AttentionMode = 'all';
  private metrics: AttentionMetrics = createEmptyMetrics();

  constructor(
    private readonly storagePath?: string,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
  }

  ingest(input: unknown): IngestResult {
    const normalized = normalizeEvent(input);
    if (!normalized.ok) return normalized;

    const { event } = normalized;
    if (this.recentEventSet.has(event.eventId)) {
      this.metrics.duplicateEvents += 1;
      return { ok: true, status: 'duplicate', session: this.sessions.get(event.sessionId), changed: false };
    }

    this.rememberEvent(event.eventId);
    const existing = this.sessions.get(event.sessionId);
    const incomingTime = Date.parse(event.occurredAt);

    if (existing && incomingTime < Date.parse(existing.occurredAt)) {
      this.metrics.staleEvents += 1;
      return { ok: true, status: 'stale', session: existing, previousState: existing.state, changed: false };
    }

    const timestamp = this.now();
    this.metrics.acceptedEvents += 1;

    if (existing && !existing.dismissed && isAttentionState(existing.state) && !isAttentionState(event.state)) {
      this.recordAttentionResolved(existing, timestamp);
    }

    const previousHistory = Array.isArray(existing?.history) ? existing.history : [];
    const nextTransition: SessionTransition = {
      eventId: event.eventId,
      state: event.state,
      title: event.title,
      ...(event.summary ? { summary: event.summary } : {}),
      occurredAt: event.occurredAt,
      recordedAt: timestamp,
    };
    const history = [...previousHistory, nextTransition].slice(-MAX_HISTORY_PER_SESSION);

    let snoozedUntil = existing?.snoozedUntil;
    if (typeof snoozedUntil === 'number') {
      if (snoozedUntil <= timestamp || shouldWakeFromSnooze(existing?.state, event.state)) {
        snoozedUntil = undefined;
      }
    }

    const session: SessionRecord = {
      ...event,
      receivedAt: existing?.receivedAt ?? timestamp,
      updatedAt: timestamp,
      dismissed: false,
      ...(existing?.pinned ? { pinned: true } : {}),
      ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
      history,
    };

    this.sessions.set(event.sessionId, session);
    this.persist();
    const result = {
      ok: true as const,
      status: 'accepted' as const,
      session,
      previousState: existing?.state,
      changed: existing?.state !== event.state,
    };
    this.emit();
    return result;
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  dismiss(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.dismissed) return false;
    const timestamp = this.now();
    if (isAttentionState(session.state)) {
      this.recordAttentionResolved(session, timestamp);
    }
    session.dismissed = true;
    session.snoozedUntil = undefined;
    session.updatedAt = timestamp;
    this.persist();
    this.emit();
    return true;
  }

  snooze(sessionId: string, durationMs: number): boolean {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return false;
    const session = this.sessions.get(sessionId);
    if (!session || session.dismissed || !isAttentionState(session.state)) return false;
    const timestamp = this.now();
    session.snoozedUntil = timestamp + Math.round(durationMs);
    session.updatedAt = timestamp;
    this.persist();
    this.emit();
    return true;
  }

  unsnooze(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.dismissed || session.snoozedUntil === undefined) return false;
    session.snoozedUntil = undefined;
    session.updatedAt = this.now();
    this.persist();
    this.emit();
    return true;
  }

  togglePin(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.dismissed) return false;
    session.pinned = !session.pinned;
    if (!session.pinned) delete session.pinned;
    session.updatedAt = this.now();
    this.persist();
    this.emit();
    return true;
  }

  recordFocusOutcome(ok: boolean): void {
    this.metrics.focusAttempts += 1;
    if (ok) this.metrics.focusSuccesses += 1;
    this.persist();
    this.emit();
  }

  clearFinished(): number {
    let cleared = 0;
    for (const session of this.sessions.values()) {
      if (!session.dismissed && (session.state === 'done' || session.state === 'offline')) {
        session.dismissed = true;
        session.updatedAt = this.now();
        cleared += 1;
      }
    }
    if (cleared > 0) {
      this.persist();
      this.emit();
    }
    return cleared;
  }

  setAttentionMode(mode: AttentionMode): void {
    if (!isAttentionMode(mode) || this.attentionMode === mode) return;
    this.attentionMode = mode;
    this.persist();
    this.emit();
  }

  setMuted(muted: boolean): void {
    const nextMode: AttentionMode = muted ? 'dnd' : (this.attentionMode === 'dnd' ? 'all' : this.attentionMode);
    if (nextMode === this.attentionMode) return;
    this.attentionMode = nextMode;
    this.persist();
    this.emit();
  }

  getMetrics(): AttentionMetrics {
    return { ...this.metrics };
  }

  snapshot(): IslandSnapshot {
    return {
      sessions: sortSessions([...this.sessions.values()].filter((session) => !session.dismissed)),
      muted: this.attentionMode === 'dnd',
      attentionMode: this.attentionMode,
      metrics: { ...this.metrics },
      updatedAt: this.now(),
    };
  }

  subscribe(listener: (snapshot: IslandSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private recordAttentionResolved(session: SessionRecord, resolvedAt: number): void {
    const occurredAt = Date.parse(session.occurredAt);
    const waitMs = Number.isFinite(occurredAt) ? Math.max(0, resolvedAt - occurredAt) : 0;
    this.metrics.resolvedAttentions += 1;
    this.metrics.totalAttentionWaitMs += waitMs;
    if (waitMs > this.metrics.maxAttentionWaitMs) {
      this.metrics.maxAttentionWaitMs = waitMs;
    }
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private rememberEvent(eventId: string): void {
    if (this.recentEventSet.has(eventId)) return;
    this.recentEventIds.push(eventId);
    this.recentEventSet.add(eventId);
    if (this.recentEventIds.length > 2000) {
      const removed = this.recentEventIds.shift();
      if (removed) this.recentEventSet.delete(removed);
    }
  }

  private load(): void {
    if (!this.storagePath || !existsSync(this.storagePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.storagePath, 'utf8')) as Partial<PersistedStore>;
      if (isAttentionMode(parsed.attentionMode)) {
        this.attentionMode = parsed.attentionMode;
      } else {
        this.attentionMode = parsed.muted === true ? 'dnd' : 'all';
      }
      this.metrics = sanitizeMetrics(parsed.metrics);
      for (const eventId of Array.isArray(parsed.recentEventIds) ? parsed.recentEventIds.slice(-2000) : []) {
        if (typeof eventId === 'string') this.rememberEvent(eventId);
      }
      for (const session of Array.isArray(parsed.sessions) ? parsed.sessions : []) {
        if (isSessionRecord(session)) {
          const sanitized: SessionRecord = {
            ...session,
            ...(typeof session.snoozedUntil === 'number' && Number.isFinite(session.snoozedUntil)
              ? { snoozedUntil: session.snoozedUntil }
              : { snoozedUntil: undefined }),
            ...(session.pinned === true ? { pinned: true } : {}),
            ...(Array.isArray(session.history)
              ? { history: session.history.filter(isTransition).slice(-MAX_HISTORY_PER_SESSION) }
              : {}),
          };
          if (sanitized.snoozedUntil === undefined) delete sanitized.snoozedUntil;
          if (!sanitized.pinned) delete sanitized.pinned;
          this.sessions.set(sanitized.sessionId, sanitized);
        }
      }
    } catch {
      // A damaged local cache must not prevent the island from starting.
    }
  }

  private persist(): void {
    if (!this.storagePath) return;
    const payload: PersistedStore = {
      version: 2,
      muted: this.attentionMode === 'dnd',
      attentionMode: this.attentionMode,
      metrics: this.metrics,
      recentEventIds: this.recentEventIds,
      sessions: [...this.sessions.values()],
    };
    mkdirSync(dirname(this.storagePath), { recursive: true });
    const temporaryPath = `${this.storagePath}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporaryPath, this.storagePath);
  }
}
