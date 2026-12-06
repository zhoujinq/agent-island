export const AGENT_STATES = [
  'waiting_approval',
  'error',
  'waiting_input',
  'done',
  'running',
  'offline',
] as const;

export type AgentState = (typeof AGENT_STATES)[number];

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

export interface SessionRecord extends AgentEvent {
  receivedAt: number;
  updatedAt: number;
  dismissed: boolean;
}

export interface IslandSnapshot {
  sessions: SessionRecord[];
  muted: boolean;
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
