import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { sortSessions } from '../../shared/view';
import { isAgentState } from '../../shared/types';
import type { AgentState, IslandSnapshot, SessionRecord } from '../../shared/types';
import { normalizeEvent } from './events';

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
  version: 1;
  muted: boolean;
  recentEventIds: string[];
  sessions: SessionRecord[];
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

export class SessionStore {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly recentEventIds: string[] = [];
  private readonly recentEventSet = new Set<string>();
  private readonly listeners = new Set<(snapshot: IslandSnapshot) => void>();
  private muted = false;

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
      return { ok: true, status: 'duplicate', session: this.sessions.get(event.sessionId), changed: false };
    }

    this.rememberEvent(event.eventId);
    const existing = this.sessions.get(event.sessionId);
    const incomingTime = Date.parse(event.occurredAt);

    if (existing && incomingTime < Date.parse(existing.occurredAt)) {
      return { ok: true, status: 'stale', session: existing, previousState: existing.state, changed: false };
    }

    const timestamp = this.now();
    const session: SessionRecord = {
      ...event,
      receivedAt: existing?.receivedAt ?? timestamp,
      updatedAt: timestamp,
      dismissed: false,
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
    session.dismissed = true;
    session.updatedAt = this.now();
    this.persist();
    this.emit();
    return true;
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

  setMuted(muted: boolean): void {
    if (this.muted === muted) return;
    this.muted = muted;
    this.persist();
    this.emit();
  }

  snapshot(): IslandSnapshot {
    return {
      sessions: sortSessions([...this.sessions.values()].filter((session) => !session.dismissed)),
      muted: this.muted,
      updatedAt: this.now(),
    };
  }

  subscribe(listener: (snapshot: IslandSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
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
      this.muted = parsed.muted === true;
      for (const eventId of Array.isArray(parsed.recentEventIds) ? parsed.recentEventIds.slice(-2000) : []) {
        if (typeof eventId === 'string') this.rememberEvent(eventId);
      }
      for (const session of Array.isArray(parsed.sessions) ? parsed.sessions : []) {
        if (isSessionRecord(session)) this.sessions.set(session.sessionId, session);
      }
    } catch {
      // A damaged local cache must not prevent the island from starting.
    }
  }

  private persist(): void {
    if (!this.storagePath) return;
    const payload: PersistedStore = {
      version: 1,
      muted: this.muted,
      recentEventIds: this.recentEventIds,
      sessions: [...this.sessions.values()],
    };
    mkdirSync(dirname(this.storagePath), { recursive: true });
    const temporaryPath = `${this.storagePath}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporaryPath, this.storagePath);
  }
}
