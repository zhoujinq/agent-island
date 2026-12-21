export const AGENT_STATES = [
  'waiting_approval',
  'error',
  'waiting_input',
  'done',
  'running',
  'offline',
] as const;

export type AgentState = (typeof AGENT_STATES)[number];

export const ATTENTION_MODES = ['all', 'critical_only', 'dnd'] as const;

export type AttentionMode = (typeof ATTENTION_MODES)[number];

export type SourceKind =
  | 'windows-terminal'
  | 'vscode'
  | 'cursor'
  | 'application'
  | 'deeplink'
  | 'unknown';

export interface ProjectReference {
  name?: string;
  path?: string;
}

export interface SourceReference {
  kind: SourceKind;
  processId?: number;
  windowTitle?: string;
  workspace?: string;
  deeplink?: string;
}

export interface AgentEvent {
  eventId: string;
  agent: string;
  sessionId: string;
  state: AgentState;
  occurredAt: string;
  title: string;
  summary?: string;
  project?: ProjectReference;
  source?: SourceReference;
}

export interface SessionTransition {
  eventId: string;
  state: AgentState;
  title: string;
  summary?: string;
  occurredAt: string;
  recordedAt: number;
}

export interface SessionRecord extends AgentEvent {
  receivedAt: number;
  updatedAt: number;
  dismissed: boolean;
  snoozedUntil?: number;
  pinned?: boolean;
  history?: SessionTransition[];
}

export interface AttentionMetrics {
  acceptedEvents: number;
  duplicateEvents: number;
  staleEvents: number;
  resolvedAttentions: number;
  totalAttentionWaitMs: number;
  maxAttentionWaitMs: number;
  focusAttempts: number;
  focusSuccesses: number;
}

export interface IslandSnapshot {
  sessions: SessionRecord[];
  muted: boolean;
  attentionMode: AttentionMode;
  metrics: AttentionMetrics;
  updatedAt: number;
}

export interface FocusResult {
  ok: boolean;
  method?: 'process' | 'window-title' | 'deeplink' | 'project-path';
  message: string;
}

export function isAgentState(value: unknown): value is AgentState {
  return typeof value === 'string' && AGENT_STATES.includes(value as AgentState);
}

export function isAttentionMode(value: unknown): value is AttentionMode {
  return typeof value === 'string' && ATTENTION_MODES.includes(value as AttentionMode);
}

export function createEmptyMetrics(): AttentionMetrics {
  return {
    acceptedEvents: 0,
    duplicateEvents: 0,
    staleEvents: 0,
    resolvedAttentions: 0,
    totalAttentionWaitMs: 0,
    maxAttentionWaitMs: 0,
    focusAttempts: 0,
    focusSuccesses: 0,
  };
}
