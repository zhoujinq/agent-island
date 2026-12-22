import { findForbiddenKey, isPlainRecord, validateEventStrict } from './protocol';
import type { ProtocolIssue } from './protocol';
import type { AgentEvent, AgentState } from './types';

/**
 * v0.3.0 adapter mapping layer (pure, runs in Node daemon and browser inspector).
 *
 * External agent payloads are normalized into a canonical lifecycle kind
 * (session_start / tool_running / needs_attention / completed / error /
 * session_end) and then into the Agent Island protocol state.
 */

export const ADAPTER_SOURCES = ['claude-code', 'codex', 'openclaw', 'generic'] as const;
export type AdapterSource = (typeof ADAPTER_SOURCES)[number];

export const CANONICAL_KINDS = [
  'session_start',
  'tool_running',
  'needs_attention',
  'completed',
  'error',
  'session_end',
] as const;
export type CanonicalKind = (typeof CANONICAL_KINDS)[number];

export const ADAPTER_SOURCE_LABELS: Record<AdapterSource, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex CLI',
  openclaw: 'OpenClaw',
  generic: 'Generic',
};

export function isAdapterSource(value: unknown): value is AdapterSource {
  return typeof value === 'string' && (ADAPTER_SOURCES as readonly string[]).includes(value);
}

export type AdapterMapResult =
  | {
      ok: true;
      status: 'mapped';
      source: AdapterSource;
      canonical: CanonicalKind;
      event: AgentEvent;
      wire: Record<string, unknown>;
    }
  | { ok: true; status: 'ignored'; source: AdapterSource; reason: string }
  | { ok: false; source: string; error: string; issues: ProtocolIssue[] };

interface Draft {
  canonical: CanonicalKind;
  state: AgentState;
  sessionId: string;
  title: string;
  summary?: string;
  eventId?: string;
  occurredAt?: string;
  agent: string;
  cwd?: string;
}

const MAX_TEXT = 4000;

function str(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function clip(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function firstString(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = str(input[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

/** Small deterministic FNV-1a hash so fallback event ids are stable across runtimes. */
export function stableHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function normalizeOccurredAt(value: unknown, now: number): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e11 ? value * 1000 : value;
    if (Number.isFinite(new Date(ms).getTime())) return new Date(ms).toISOString();
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date(now).toISOString();
}

function toWire(event: AgentEvent): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    event_id: event.eventId,
    agent: event.agent,
    session_id: event.sessionId,
    state: event.state,
    occurred_at: event.occurredAt,
    title: event.title,
  };
  if (event.summary) wire.summary = event.summary;
  if (event.project) {
    const project: Record<string, unknown> = {};
    if (event.project.name) project.name = event.project.name;
    if (event.project.path) project.path = event.project.path;
    wire.project = project;
  }
  if (event.source) {
    const source: Record<string, unknown> = { kind: event.source.kind };
    if (event.source.processId) source.process_id = event.source.processId;
    if (event.source.windowTitle) source.window_title = event.source.windowTitle;
    if (event.source.workspace) source.workspace = event.source.workspace;
    if (event.source.deeplink) source.deeplink = event.source.deeplink;
    wire.source = source;
  }
  return wire;
}

function finalize(source: AdapterSource, draft: Draft, now: number): AdapterMapResult {
  const occurredAt = normalizeOccurredAt(draft.occurredAt, now);
  const sessionId = clip(draft.sessionId, 240) ?? `${draft.agent}-session`;
  const eventId = clip(draft.eventId, 160)
    ?? `${source}:${stableHash(`${sessionId}|${draft.canonical}|${draft.title}|${draft.summary ?? ''}|${occurredAt}`)}`;
  const cwd = clip(draft.cwd, 1024);
  const wire: Record<string, unknown> = {
    event_id: eventId,
    agent: draft.agent,
    session_id: sessionId,
    state: draft.state,
    occurred_at: occurredAt,
    title: clip(draft.title, 240),
  };
  const summary = clip(draft.summary, MAX_TEXT);
  if (summary) wire.summary = summary;
  if (cwd) {
    wire.project = { name: clip(basename(cwd), 160), path: cwd };
    wire.source = { kind: 'unknown', workspace: cwd };
  }
  const validated = validateEventStrict(wire, { now });
  if (!validated.ok) return { ok: false, source, error: validated.error, issues: validated.issues };
  return { ok: true, status: 'mapped', source, canonical: draft.canonical, event: validated.event, wire: toWire(validated.event) };
}

const APPROVAL_PATTERN = /permission|approval|approve|deny|批准|审批/i;

function mapClaude(input: Record<string, unknown>): Draft | string {
  const hook = firstString(input, ['hook_event_name', 'hookEventName']);
  if (!hook) return 'Claude Code payload needs hook_event_name';
  const cwd = str(input.cwd);
  const sessionId = firstString(input, ['session_id', 'sessionId'])
    ?? `claude-${stableHash(cwd ?? 'default')}`;
  const summary = firstString(input, ['message', 'tool_name', 'last_assistant_message', 'reason']);
  const base = { sessionId, summary, cwd, agent: 'claude-code', eventId: undefined as string | undefined };
  const toolId = firstString(input, ['tool_use_id']);

  switch (hook) {
    case 'SessionStart':
      return { ...base, canonical: 'session_start', state: 'running', title: 'Claude Code 会话已开始' };
    case 'UserPromptSubmit':
      return { ...base, canonical: 'tool_running', state: 'running', title: 'Claude Code 正在处理新任务' };
    case 'PreToolUse':
    case 'PostToolUse':
      return {
        ...base,
        canonical: 'tool_running',
        state: 'running',
        title: str(input.tool_name) ? `Claude Code 正在执行 ${clip(str(input.tool_name), 80)}` : 'Claude Code 正在运行',
      };
    case 'PermissionRequest':
      return { ...base, canonical: 'needs_attention', state: 'waiting_approval', title: '等待工具审批', eventId: toolId ? `claude:${toolId}:permission` : undefined };
    case 'Notification': {
      const approval = APPROVAL_PATTERN.test(String(input.message ?? ''));
      return {
        ...base,
        canonical: 'needs_attention',
        state: approval ? 'waiting_approval' : 'waiting_input',
        title: approval ? 'Claude Code 等待审批' : 'Claude Code 需要你',
      };
    }
    case 'Stop':
      return { ...base, canonical: 'completed', state: 'done', title: 'Claude Code 本轮已完成' };
    case 'SubagentStop':
      return { ...base, canonical: 'tool_running', state: 'running', title: '子 Agent 已完成，主任务继续' };
    case 'SessionEnd':
      return { ...base, canonical: 'session_end', state: 'offline', title: 'Claude Code 会话已结束' };
    default:
      return `ignored:${hook}`;
  }
}

function mapCodex(input: Record<string, unknown>): Draft | string {
  const type = firstString(input, ['type', 'event', 'event_type']);
  if (!type) return 'Codex payload needs type';
  const cwd = str(input.cwd);
  const sessionId = firstString(input, ['thread-id', 'thread_id', 'threadId', 'session_id', 'conversation_id'])
    ?? `codex-${stableHash(cwd ?? 'default')}`;
  const turnId = firstString(input, ['turn-id', 'turn_id', 'turnId']);
  const base = {
    sessionId,
    cwd,
    agent: 'codex',
    summary: firstString(input, ['last-assistant-message', 'last_assistant_message', 'message', 'command', 'reason']),
  };
  const normalized = type.toLowerCase().replace(/_/g, '-');

  if (normalized === 'agent-turn-complete' || normalized === 'turn-complete' || normalized === 'task-complete') {
    return { ...base, canonical: 'completed', state: 'done', title: 'Codex 本轮已完成', eventId: turnId ? `codex:${turnId}` : undefined };
  }
  if (/approval|permission/.test(normalized)) {
    return { ...base, canonical: 'needs_attention', state: 'waiting_approval', title: 'Codex 等待命令审批' };
  }
  if (/error|failed|failure/.test(normalized)) {
    return { ...base, canonical: 'error', state: 'error', title: 'Codex 运行出错' };
  }
  if (/input-required|waiting-input|needs-input/.test(normalized)) {
    return { ...base, canonical: 'needs_attention', state: 'waiting_input', title: 'Codex 需要你回答' };
  }
  if (/session-start|thread-start|task-start|turn-start/.test(normalized)) {
    return { ...base, canonical: 'session_start', state: 'running', title: 'Codex 会话已开始' };
  }
  if (/session-end|shutdown/.test(normalized)) {
    return { ...base, canonical: 'session_end', state: 'offline', title: 'Codex 会话已结束' };
  }
  if (/exec|tool|command|patch|running/.test(normalized)) {
    return { ...base, canonical: 'tool_running', state: 'running', title: 'Codex 正在运行' };
  }
  return `ignored:${type}`;
}

function mapOpenClaw(input: Record<string, unknown>): Draft | string {
  const type = firstString(input, ['event', 'type', 'kind', 'hook', 'action']);
  if (!type) return 'OpenClaw payload needs event';
  const cwd = firstString(input, ['workspace', 'cwd', 'workspaceDir']);
  const sessionId = firstString(input, ['sessionKey', 'session_key', 'sessionId', 'session_id', 'runId', 'run_id'])
    ?? `openclaw-${stableHash(cwd ?? 'default')}`;
  const base = {
    sessionId,
    cwd,
    agent: 'openclaw',
    summary: firstString(input, ['message', 'text', 'summary', 'tool', 'toolName', 'error']),
    eventId: firstString(input, ['eventId', 'event_id', 'id']),
    occurredAt: firstString(input, ['timestamp', 'occurred_at', 'ts']),
  };
  const normalized = type.toLowerCase().replace(/[._\s]+/g, '-');

  if (/approval|permission|confirm/.test(normalized)) {
    return { ...base, canonical: 'needs_attention', state: 'waiting_approval', title: 'OpenClaw 等待审批' };
  }
  if (/error|fail|crash/.test(normalized)) {
    return { ...base, canonical: 'error', state: 'error', title: 'OpenClaw 运行出错' };
  }
  if (/needs-attention|waiting|input|question|ask|notify|notification/.test(normalized)) {
    return { ...base, canonical: 'needs_attention', state: 'waiting_input', title: 'OpenClaw 需要你' };
  }
  if (/complete|completed|done|finish|finished|end-run|run-end/.test(normalized) && !/session-end/.test(normalized)) {
    return { ...base, canonical: 'completed', state: 'done', title: 'OpenClaw 任务已完成' };
  }
  if (/session-end|stop|shutdown|offline/.test(normalized)) {
    return { ...base, canonical: 'session_end', state: 'offline', title: 'OpenClaw 会话已结束' };
  }
  if (/session-start|start|begin/.test(normalized)) {
    return { ...base, canonical: 'session_start', state: 'running', title: 'OpenClaw 会话已开始' };
  }
  if (/tool|exec|running|progress|step|message/.test(normalized)) {
    return { ...base, canonical: 'tool_running', state: 'running', title: 'OpenClaw 正在运行' };
  }
  return `ignored:${type}`;
}

const GENERIC_KIND_ALIASES: Record<string, { canonical: CanonicalKind; state: AgentState }> = {
  session_start: { canonical: 'session_start', state: 'running' },
  start: { canonical: 'session_start', state: 'running' },
  tool_running: { canonical: 'tool_running', state: 'running' },
  running: { canonical: 'tool_running', state: 'running' },
  needs_attention: { canonical: 'needs_attention', state: 'waiting_input' },
  waiting_input: { canonical: 'needs_attention', state: 'waiting_input' },
  waiting_approval: { canonical: 'needs_attention', state: 'waiting_approval' },
  completed: { canonical: 'completed', state: 'done' },
  done: { canonical: 'completed', state: 'done' },
  error: { canonical: 'error', state: 'error' },
  failed: { canonical: 'error', state: 'error' },
  session_end: { canonical: 'session_end', state: 'offline' },
  offline: { canonical: 'session_end', state: 'offline' },
};

function stateToCanonical(state: AgentState): CanonicalKind {
  if (state === 'waiting_approval' || state === 'waiting_input') return 'needs_attention';
  if (state === 'done') return 'completed';
  if (state === 'error') return 'error';
  if (state === 'offline') return 'session_end';
  return 'tool_running';
}

function mapGeneric(input: Record<string, unknown>, now: number): AdapterMapResult | Draft | string {
  // Already an Agent Island protocol event: validate strictly, never coerce.
  if (Object.hasOwn(input, 'state') && (Object.hasOwn(input, 'event_id') || Object.hasOwn(input, 'eventId'))) {
    const validated = validateEventStrict(input, { now });
    if (!validated.ok) return { ok: false, source: 'generic', error: validated.error, issues: validated.issues };
    return {
      ok: true,
      status: 'mapped',
      source: 'generic',
      canonical: stateToCanonical(validated.event.state),
      event: validated.event,
      wire: toWire(validated.event),
    };
  }

  const kindRaw = firstString(input, ['kind', 'event', 'type', 'status']);
  if (!kindRaw) return 'Generic payload needs state+event_id or kind/event/type';
  const alias = GENERIC_KIND_ALIASES[kindRaw.toLowerCase().replace(/[-\s]+/g, '_')];
  if (!alias) return `ignored:${kindRaw}`;
  const cwd = firstString(input, ['cwd', 'project_path', 'workspace']);
  return {
    canonical: alias.canonical,
    state: alias.state,
    agent: (firstString(input, ['agent', 'source_agent', 'name']) ?? 'generic').toLowerCase(),
    sessionId: firstString(input, ['session_id', 'sessionId', 'session']) ?? 'generic-session',
    title: firstString(input, ['title', 'message']) ?? `Generic · ${alias.canonical}`,
    summary: firstString(input, ['summary', 'detail', 'description']),
    eventId: firstString(input, ['event_id', 'eventId', 'id']),
    occurredAt: firstString(input, ['occurred_at', 'occurredAt', 'timestamp']),
    cwd,
  };
}

/** Maps one external payload from a known adapter source to an Agent Island event. */
export function mapAdapterPayload(source: string, payload: unknown, options: { now?: number } = {}): AdapterMapResult {
  const now = options.now ?? Date.now();
  if (!isAdapterSource(source)) {
    return {
      ok: false,
      source,
      error: `Unknown adapter source; expected one of ${ADAPTER_SOURCES.join(', ')}`,
      issues: [{ path: ':source', code: 'enum', message: 'Unknown adapter source' }],
    };
  }
  if (!isPlainRecord(payload)) {
    return {
      ok: false,
      source,
      error: 'Adapter payload must be a JSON object',
      issues: [{ path: '$', code: 'not_object', message: 'Adapter payload must be a JSON object' }],
    };
  }
  const forbidden = findForbiddenKey(payload);
  if (forbidden) {
    return {
      ok: false,
      source,
      error: 'Adapter payload contains a forbidden key',
      issues: [{ path: forbidden, code: 'forbidden_key', message: `Forbidden or unsafe key at ${forbidden}` }],
    };
  }

  const mapped = source === 'claude-code'
    ? mapClaude(payload)
    : source === 'codex'
      ? mapCodex(payload)
      : source === 'openclaw'
        ? mapOpenClaw(payload)
        : mapGeneric(payload, now);

  if (typeof mapped !== 'string') {
    if ('ok' in mapped) return mapped;
    return finalize(source, mapped, now);
  }
  if (mapped.startsWith('ignored:')) {
    return { ok: true, status: 'ignored', source, reason: `Unrecognized ${source} event: ${clip(mapped.slice(8), 80)}` };
  }
  return {
    ok: false,
    source,
    error: mapped,
    issues: [{ path: '$', code: 'required', message: mapped }],
  };
}

/** Sample payloads used by the protocol inspector and tests. All values are fictional. */
export const ADAPTER_SAMPLES: Record<AdapterSource, Record<string, unknown>> = {
  'claude-code': {
    hook_event_name: 'PermissionRequest',
    session_id: 'claude-demo-01',
    tool_name: 'Bash',
    tool_use_id: 'toolu_demo_001',
    message: 'npm run build',
    cwd: '/workspace/demo-project',
  },
  codex: {
    type: 'agent-turn-complete',
    'thread-id': 'codex-demo-01',
    'turn-id': 'turn-demo-01',
    'last-assistant-message': 'All checks passed.',
    cwd: '/workspace/demo-project',
  },
  openclaw: {
    event: 'approval.required',
    sessionKey: 'openclaw-demo-01',
    message: 'Allow outbound request?',
    workspace: '/workspace/demo-project',
  },
  generic: {
    kind: 'needs_attention',
    agent: 'my-agent',
    session_id: 'generic-demo-01',
    title: '需要你确认研究方向',
    summary: '继续深挖，还是开始整理报告？',
  },
};
