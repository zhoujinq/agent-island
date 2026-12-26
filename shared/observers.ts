import type { AgentEvent, AgentState } from './types';

export const OBSERVED_AGENTS = [
  'codex',
  'workbuddy',
  'antigravity',
  'doubao-work',
  'grok-bot',
] as const;

export type ObservedAgent = (typeof OBSERVED_AGENTS)[number];

export type SqliteBackendKind = 'node:sqlite' | 'python' | 'none';

export interface ObserverSourceStats {
  agent: ObservedAgent;
  available: boolean;
  initialized: boolean;
  polls: number;
  eventsEmitted: number;
  errors: number;
  lastPollAt?: number;
  lastEventAt?: number;
  lastError?: string;
}

export interface Win11ObserverStats {
  enabled: boolean;
  running: boolean;
  pollIntervalMs: number;
  sqliteBackend: SqliteBackendKind;
  totalPolls: number;
  totalEventsEmitted: number;
  sources: Record<ObservedAgent, ObserverSourceStats>;
}

export interface Win11ObserverEnvConfig {
  enabled: boolean;
  pollIntervalMs: number;
}

export function createEmptyObserverSourceStats(agent: ObservedAgent): ObserverSourceStats {
  return {
    agent,
    available: false,
    initialized: false,
    polls: 0,
    eventsEmitted: 0,
    errors: 0,
  };
}

export function createDisabledWin11ObserverStats(pollIntervalMs = 1500): Win11ObserverStats {
  return {
    enabled: false,
    running: false,
    pollIntervalMs,
    sqliteBackend: 'none',
    totalPolls: 0,
    totalEventsEmitted: 0,
    sources: {
      codex: createEmptyObserverSourceStats('codex'),
      workbuddy: createEmptyObserverSourceStats('workbuddy'),
      antigravity: createEmptyObserverSourceStats('antigravity'),
      'doubao-work': createEmptyObserverSourceStats('doubao-work'),
      'grok-bot': createEmptyObserverSourceStats('grok-bot'),
    },
  };
}

export function parseWin11ObserverEnv(
  env: Record<string, string | undefined>,
  platform: string = process.platform,
): Win11ObserverEnvConfig {
  const rawEnabled = env.AGENT_ISLAND_WIN11_OBSERVER?.trim().toLowerCase();
  let enabled: boolean;
  if (rawEnabled === '0' || rawEnabled === 'false' || rawEnabled === 'off') {
    enabled = false;
  } else if (rawEnabled === '1' || rawEnabled === 'true' || rawEnabled === 'on') {
    enabled = true;
  } else {
    enabled = platform === 'win32';
  }

  const rawInterval = Number(env.AGENT_ISLAND_WIN11_POLL_MS);
  const pollIntervalMs = Number.isFinite(rawInterval)
    ? Math.max(500, Math.min(10_000, Math.round(rawInterval)))
    : 1500;

  return { enabled, pollIntervalMs };
}

const MAX_TRACKED_KEYS = 2000;
const MAX_DOUBAO_CONVERSATIONS = 1000;

function pruneMapPreserving<K, V>(map: Map<K, V>, maxEntries: number, activeKeys: ReadonlySet<K>): void {
  if (map.size <= maxEntries) return;
  for (const key of map.keys()) {
    if (map.size <= maxEntries) break;
    if (!activeKeys.has(key)) map.delete(key);
  }
}

function pruneMapOldest<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

function sanitizeIdPart(raw: string, fallback = 'default'): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 80);
  return cleaned.length > 0 ? cleaned : fallback;
}

function normalizeTimestamp(value: number | string | null | undefined, fallbackMs: number): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Handle Unix seconds vs milliseconds
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function buildObservedEvent(input: {
  agent: ObservedAgent;
  eventId: string;
  sessionId: string;
  state: AgentState;
  occurredAt: string;
  title: string;
  summary?: string;
}): AgentEvent {
  return {
    eventId: input.eventId,
    agent: input.agent,
    sessionId: input.sessionId,
    state: input.state,
    occurredAt: input.occurredAt,
    title: input.title,
    ...(input.summary ? { summary: input.summary } : {}),
    source: {
      kind: 'unknown',
    },
  };
}

// ============================================================================
// 1. Codex (thread_history_1.sqlite -> thread_turns)
// ============================================================================

export interface CodexTurnRow {
  id: string;
  threadId: string;
  status: string;
  startedAt?: number | string | null;
  completedAt?: number | string | null;
  updatedAt?: number | string | null;
}

function normalizeCodexStatus(status: string): 'inProgress' | 'completed' | 'failed' | 'interrupted' | 'other' {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'inprogress' || normalized === 'in_progress' || normalized === 'running') return 'inProgress';
  if (normalized === 'completed' || normalized === 'done' || normalized === 'succeeded') return 'completed';
  if (normalized === 'failed' || normalized === 'error') return 'failed';
  if (normalized === 'interrupted' || normalized === 'cancelled' || normalized === 'canceled') return 'interrupted';
  return 'other';
}

export class CodexTurnTracker {
  private initialized = false;
  private readonly statusByKey = new Map<string, string>();
  private seq = 0;

  get isInitialized(): boolean {
    return this.initialized;
  }

  poll(rows: readonly CodexTurnRow[], now = Date.now()): AgentEvent[] {
    if (!this.initialized) {
      for (const row of rows) {
        const key = `${row.threadId}:${row.id}`;
        this.statusByKey.set(key, normalizeCodexStatus(row.status));
      }
      this.initialized = true;
      return [];
    }

    const events: AgentEvent[] = [];
    for (const row of rows) {
      const key = `${row.threadId}:${row.id}`;
      const prev = this.statusByKey.get(key);
      const next = normalizeCodexStatus(row.status);
      this.statusByKey.set(key, next);

      if (prev === next) continue;

      const sessionId = `codex-win-${sanitizeIdPart(row.threadId)}-${sanitizeIdPart(row.id)}`;
      if (next === 'inProgress') {
        this.seq += 1;
        events.push(buildObservedEvent({
          agent: 'codex',
          eventId: `codex-${sanitizeIdPart(key)}-running-${this.seq}`,
          sessionId,
          state: 'running',
          occurredAt: normalizeTimestamp(row.startedAt ?? row.updatedAt, now),
          title: '正在处理任务',
        }));
      } else if (next === 'completed' && (prev === undefined || prev === 'inProgress' || prev === 'other')) {
        this.seq += 1;
        events.push(buildObservedEvent({
          agent: 'codex',
          eventId: `codex-${sanitizeIdPart(key)}-done-${this.seq}`,
          sessionId,
          state: 'done',
          occurredAt: normalizeTimestamp(row.completedAt ?? row.updatedAt, now),
          title: '一轮对话已完成',
        }));
      } else if ((next === 'failed' || next === 'interrupted') && (prev === undefined || prev === 'inProgress' || prev === 'other')) {
        this.seq += 1;
        events.push(buildObservedEvent({
          agent: 'codex',
          eventId: `codex-${sanitizeIdPart(key)}-error-${this.seq}`,
          sessionId,
          state: 'error',
          occurredAt: normalizeTimestamp(row.completedAt ?? row.updatedAt, now),
          title: next === 'interrupted' ? '任务已中断' : '任务执行出错',
        }));
      }
    }

    if (this.statusByKey.size > MAX_TRACKED_KEYS) {
      const active = new Set(rows.map((r) => `${r.threadId}:${r.id}`));
      pruneMapPreserving(this.statusByKey, MAX_TRACKED_KEYS, active);
    }

    return events;
  }
}

// ============================================================================
// 2. WorkBuddy (workbuddy.db -> sessions)
// ============================================================================

export interface WorkBuddySessionRow {
  id: string;
  status: string;
  updatedAt?: number | string | null;
}

function normalizeWorkBuddyStatus(status: string): 'active' | 'completed' | 'error' | 'ignored' {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'active' || normalized === 'running' || normalized === 'in_progress') return 'active';
  if (normalized === 'completed' || normalized === 'done') return 'completed';
  if (normalized === 'error' || normalized === 'failed') return 'error';
  return 'ignored';
}

export class WorkBuddySessionTracker {
  private initialized = false;
  private readonly statusById = new Map<string, string>();
  private seq = 0;

  get isInitialized(): boolean {
    return this.initialized;
  }

  poll(rows: readonly WorkBuddySessionRow[], now = Date.now()): AgentEvent[] {
    if (!this.initialized) {
      for (const row of rows) {
        this.statusById.set(row.id, normalizeWorkBuddyStatus(row.status));
      }
      this.initialized = true;
      return [];
    }

    const events: AgentEvent[] = [];
    for (const row of rows) {
      const prev = this.statusById.get(row.id);
      const next = normalizeWorkBuddyStatus(row.status);
      this.statusById.set(row.id, next);

      if (prev === next || next === 'ignored') continue;

      const sessionId = `workbuddy-win-${sanitizeIdPart(row.id)}`;
      if (next === 'active') {
        this.seq += 1;
        events.push(buildObservedEvent({
          agent: 'workbuddy',
          eventId: `workbuddy-${sanitizeIdPart(row.id)}-running-${this.seq}`,
          sessionId,
          state: 'running',
          occurredAt: normalizeTimestamp(row.updatedAt, now),
          title: '正在处理任务',
        }));
      } else if (next === 'completed' && (prev === undefined || prev === 'active' || prev === 'ignored')) {
        this.seq += 1;
        events.push(buildObservedEvent({
          agent: 'workbuddy',
          eventId: `workbuddy-${sanitizeIdPart(row.id)}-done-${this.seq}`,
          sessionId,
          state: 'done',
          occurredAt: normalizeTimestamp(row.updatedAt, now),
          title: '一轮对话已完成',
        }));
      } else if (next === 'error' && (prev === undefined || prev === 'active' || prev === 'ignored')) {
        this.seq += 1;
        events.push(buildObservedEvent({
          agent: 'workbuddy',
          eventId: `workbuddy-${sanitizeIdPart(row.id)}-error-${this.seq}`,
          sessionId,
          state: 'error',
          occurredAt: normalizeTimestamp(row.updatedAt, now),
          title: '任务执行出错',
        }));
      }
    }

    if (this.statusById.size > MAX_TRACKED_KEYS) {
      const active = new Set(rows.map((r) => r.id));
      pruneMapPreserving(this.statusById, MAX_TRACKED_KEYS, active);
    }

    return events;
  }
}

// ============================================================================
// 3. Antigravity (conversation_summaries.db -> conversation_summaries)
// ============================================================================

export interface AntigravityConversationRow {
  id: string;
  status: string;
  notFullyIdle?: number | boolean | null;
  killed?: number | boolean | null;
  nestingDepth?: number | null;
  parentConversationId?: string | null;
  updatedAt?: number | string | null;
}

type AntigravityPhase = 'running' | 'idle' | 'killed';

export function isAntigravityMainConversation(row: Pick<AntigravityConversationRow, 'nestingDepth' | 'parentConversationId'>): boolean {
  const depthOk = row.nestingDepth === undefined || row.nestingDepth === null || row.nestingDepth === 0;
  const parentOk = !row.parentConversationId || row.parentConversationId.trim() === '';
  return depthOk && parentOk;
}

function classifyAntigravityPhase(row: AntigravityConversationRow): AntigravityPhase {
  if (Boolean(row.killed)) return 'killed';
  const status = row.status.trim().toUpperCase();
  const isIdle = status === 'CASCADE_RUN_STATUS_IDLE' && !Boolean(row.notFullyIdle);
  return isIdle ? 'idle' : 'running';
}

export class AntigravityConversationTracker {
  private initialized = false;
  private readonly phaseById = new Map<string, AntigravityPhase>();
  private seq = 0;

  get isInitialized(): boolean {
    return this.initialized;
  }

  poll(rows: readonly AntigravityConversationRow[], now = Date.now()): AgentEvent[] {
    const mainRows = rows.filter(isAntigravityMainConversation);
    if (!this.initialized) {
      for (const row of mainRows) {
        this.phaseById.set(row.id, classifyAntigravityPhase(row));
      }
      this.initialized = true;
      return [];
    }

    const events: AgentEvent[] = [];
    for (const row of mainRows) {
      const prev = this.phaseById.get(row.id);
      const next = classifyAntigravityPhase(row);
      this.phaseById.set(row.id, next);

      if (prev === next) continue;

      const sessionId = `antigravity-win-${sanitizeIdPart(row.id)}`;
      if (next === 'running') {
        this.seq += 1;
        events.push(buildObservedEvent({
          agent: 'antigravity',
          eventId: `antigravity-${sanitizeIdPart(row.id)}-running-${this.seq}`,
          sessionId,
          state: 'running',
          occurredAt: normalizeTimestamp(row.updatedAt, now),
          title: '正在处理任务',
        }));
      } else if (next === 'idle' && prev === 'running') {
        this.seq += 1;
        events.push(buildObservedEvent({
          agent: 'antigravity',
          eventId: `antigravity-${sanitizeIdPart(row.id)}-done-${this.seq}`,
          sessionId,
          state: 'done',
          occurredAt: normalizeTimestamp(row.updatedAt, now),
          title: '一轮对话已完成',
        }));
      }
    }

    if (this.phaseById.size > MAX_TRACKED_KEYS) {
      const active = new Set(mainRows.map((r) => r.id));
      pruneMapPreserving(this.phaseById, MAX_TRACKED_KEYS, active);
    }

    return events;
  }
}

// ============================================================================
// 4. 豆包工作 (saman_frontend_*.log incremental tail)
// ============================================================================

export interface DoubaoAgentFinishedMatch {
  conversationId: string;
  messageId?: string;
}

const DOUBAO_MAIN_AGENT_RE = /(?:"agent_type"\s*:\s*"main_agent"|\bagent_type\s*=\s*main_agent\b)/i;
const DOUBAO_WS_SOURCE_RE = /(?:"source"\s*:\s*"ws"|\bsource\s*=\s*ws\b)/i;
const DOUBAO_HTTP_SOURCE_RE = /(?:"source"\s*:\s*"http-api"|\bsource\s*=\s*http-api\b)/i;
const DOUBAO_DISPATCHED_RE = /(?:"status"\s*:\s*"dispatched"|\bstatus\s*=\s*dispatched\b)/i;
const DOUBAO_CONV_ID_RE = /(?:"(?:conversation_id|conversationId)"\s*:\s*"([^"\s]+)"|\b(?:conversation_id|conversationId)\s*=\s*"?([A-Za-z0-9_.:-]+)"?)/;
const DOUBAO_MSG_ID_RE = /(?:"(?:message_id|messageId|event_id)"\s*:\s*"([^"\s]+)"|\b(?:message_id|messageId|event_id)\s*=\s*"?([A-Za-z0-9_.:-]+)"?)/;

export function parseDoubaoAgentFinishedLine(line: string): DoubaoAgentFinishedMatch | null {
  if (!line || !line.includes('["agent-finished"]')) return null;
  if (DOUBAO_HTTP_SOURCE_RE.test(line)) return null;
  if (!DOUBAO_MAIN_AGENT_RE.test(line)) return null;
  if (!DOUBAO_WS_SOURCE_RE.test(line)) return null;
  if (!DOUBAO_DISPATCHED_RE.test(line)) return null;

  const convMatch = line.match(DOUBAO_CONV_ID_RE);
  const conversationId = sanitizeIdPart(convMatch?.[1] ?? convMatch?.[2] ?? 'default');
  const msgMatch = line.match(DOUBAO_MSG_ID_RE);
  const messageId = msgMatch?.[1] ?? msgMatch?.[2];

  return {
    conversationId,
    ...(messageId ? { messageId } : {}),
  };
}

export class DoubaoLogTracker {
  private readonly lastEmitAtByConversation = new Map<string, number>();
  private readonly turnSeqByConversation = new Map<string, number>();
  private readonly seenMessageIds = new Set<string>();
  private readonly dedupWindowMs: number;
  private seq = 0;

  constructor(options: { dedupWindowMs?: number } = {}) {
    this.dedupWindowMs = options.dedupWindowMs ?? 3000;
  }

  processLines(lines: readonly string[], now = Date.now()): AgentEvent[] {
    const events: AgentEvent[] = [];
    for (const line of lines) {
      const parsed = parseDoubaoAgentFinishedLine(line);
      if (!parsed) continue;

      if (parsed.messageId) {
        if (this.seenMessageIds.has(parsed.messageId)) continue;
        this.seenMessageIds.add(parsed.messageId);
        if (this.seenMessageIds.size > 1000) {
          const first = this.seenMessageIds.values().next().value;
          if (first) this.seenMessageIds.delete(first);
        }
      }

      const lastAt = this.lastEmitAtByConversation.get(parsed.conversationId);
      if (typeof lastAt === 'number' && now - lastAt < this.dedupWindowMs) {
        continue;
      }

      this.lastEmitAtByConversation.delete(parsed.conversationId);
      this.lastEmitAtByConversation.set(parsed.conversationId, now);
      const nextTurn = (this.turnSeqByConversation.get(parsed.conversationId) ?? 0) + 1;
      this.turnSeqByConversation.delete(parsed.conversationId);
      this.turnSeqByConversation.set(parsed.conversationId, nextTurn);
      pruneMapOldest(this.lastEmitAtByConversation, MAX_DOUBAO_CONVERSATIONS);
      pruneMapOldest(this.turnSeqByConversation, MAX_DOUBAO_CONVERSATIONS);
      this.seq += 1;

      events.push(buildObservedEvent({
        agent: 'doubao-work',
        eventId: `doubao-work-${parsed.conversationId}-${nextTurn}-${this.seq}`,
        sessionId: `doubao-work-win-${parsed.conversationId}-${nextTurn}`,
        state: 'done',
        occurredAt: new Date(now).toISOString(),
        title: '一轮对话已完成',
      }));
    }
    return events;
  }
}

// ============================================================================
// 5. Grok Bot (wpndatabase.db -> Notification + NotificationHandler)
// ============================================================================

export interface GrokBotNotificationRow {
  id: number;
  type?: string | null;
  arrivalTime?: number | null;
  /** Raw XML/text payload, inspected strictly in-memory for classification and NEVER emitted. */
  payloadText?: string | null;
}

export type GrokBotNotificationClass = 'waiting_approval' | 'done' | 'ignore';

const GROK_APPROVAL_RE = /(等待审批|请求批准|审批请求|需要审批|批准操作|请求授权|需要确认授权|approval required|permission request|waiting for approval|approve action)/i;
const GROK_NOISE_RE = /^(已连接|重新连接|正在更新|更新可用|connected|reconnected|update available)$/i;

function extractPlainTextForClassification(payloadText: string | null | undefined): string {
  if (!payloadText) return '';
  return payloadText
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifyGrokBotNotification(payloadText: string | null | undefined): GrokBotNotificationClass {
  const plain = extractPlainTextForClassification(payloadText);
  if (plain && GROK_NOISE_RE.test(plain)) return 'ignore';
  if (plain && GROK_APPROVAL_RE.test(plain)) return 'waiting_approval';
  return 'done';
}

function isSupportedWpnNotificationType(type: string | null | undefined): boolean {
  if (!type || !type.trim()) return true;
  const normalized = type.trim().toLowerCase();
  return normalized === 'toast' || normalized === 'toastcondensed';
}

/** Converts Windows FILETIME (100ns ticks since 1601-01-01) or Unix epoch into ISO timestamp. */
function normalizeWpnArrivalTime(arrivalTime: number | null | undefined, fallbackMs: number): string {
  if (typeof arrivalTime === 'number' && Number.isFinite(arrivalTime) && arrivalTime > 0) {
    // Windows FILETIME is around 1.3e17 (100ns since 1601-01-01)
    if (arrivalTime > 1e16) {
      const unixMs = Math.floor(arrivalTime / 10_000 - 11644473600000);
      if (unixMs > 946684800000 && unixMs < 4102444800000) {
        return new Date(unixMs).toISOString();
      }
    }
    return normalizeTimestamp(arrivalTime, fallbackMs);
  }
  return new Date(fallbackMs).toISOString();
}

export class GrokBotNotificationTracker {
  private initialized = false;
  private maxId = 0;
  private maxArrivalTime = 0;
  private readonly seenIds = new Set<number>();

  get isInitialized(): boolean {
    return this.initialized;
  }

  poll(rows: readonly GrokBotNotificationRow[], now = Date.now()): AgentEvent[] {
    const validRows = rows
      .filter((row) => typeof row.id === 'number' && Number.isFinite(row.id) && isSupportedWpnNotificationType(row.type))
      .sort((a, b) => a.id - b.id);

    if (!this.initialized) {
      for (const row of validRows) {
        if (row.id > this.maxId) this.maxId = row.id;
        if (typeof row.arrivalTime === 'number' && row.arrivalTime > this.maxArrivalTime) {
          this.maxArrivalTime = row.arrivalTime;
        }
        this.seenIds.add(row.id);
      }
      this.initialized = true;
      return [];
    }

    const events: AgentEvent[] = [];
    for (const row of validRows) {
      const isNewById = row.id > this.maxId;
      const isNewByArrival = typeof row.arrivalTime === 'number' && row.arrivalTime > this.maxArrivalTime && !this.seenIds.has(row.id);
      if (!isNewById && !isNewByArrival) continue;

      if (row.id > this.maxId) this.maxId = row.id;
      if (typeof row.arrivalTime === 'number' && row.arrivalTime > this.maxArrivalTime) {
        this.maxArrivalTime = row.arrivalTime;
      }
      this.seenIds.add(row.id);

      const classification = classifyGrokBotNotification(row.payloadText);
      if (classification === 'ignore') continue;

      const occurredAt = normalizeWpnArrivalTime(row.arrivalTime, now);
      if (classification === 'waiting_approval') {
        events.push(buildObservedEvent({
          agent: 'grok-bot',
          eventId: `grok-bot-notif-${row.id}-approval`,
          sessionId: `grok-bot-win-${row.id}`,
          state: 'waiting_approval',
          occurredAt,
          title: '有操作等待审批',
          summary: 'Grok Bot 有操作需要你确认',
        }));
      } else {
        events.push(buildObservedEvent({
          agent: 'grok-bot',
          eventId: `grok-bot-notif-${row.id}-done`,
          sessionId: `grok-bot-win-${row.id}`,
          state: 'done',
          occurredAt,
          title: '一轮对话已完成',
        }));
      }
    }

    if (this.seenIds.size > MAX_TRACKED_KEYS) {
      const sorted = [...this.seenIds].sort((a, b) => a - b);
      const excess = sorted.length - MAX_TRACKED_KEYS;
      for (let i = 0; i < excess; i += 1) {
        this.seenIds.delete(sorted[i]);
      }
    }

    return events;
  }
}
