import { isAgentState } from '../../shared/types';
import type { AgentEvent, ProjectReference, SourceKind, SourceReference } from '../../shared/types';

export type NormalizeResult =
  | { ok: true; event: AgentEvent }
  | { ok: false; error: string };

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function requiredString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new Error(`${field} is too long`);
  return normalized;
}

function optionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const normalized = value.trim();
  if (normalized.length === 0) return undefined;
  if (normalized.length > maxLength) throw new Error(`${field} is too long`);
  return normalized;
}

function parseProject(value: unknown): ProjectReference | undefined {
  const input = record(value);
  if (!input) return undefined;
  const name = optionalString(input.name, 'project.name', 160);
  const path = optionalString(input.path, 'project.path', 1024);
  return name || path ? { name, path } : undefined;
}

function parseSource(value: unknown): SourceReference | undefined {
  const input = record(value);
  if (!input) return undefined;

  const allowedKinds: SourceKind[] = ['windows-terminal', 'vscode', 'cursor', 'application', 'deeplink', 'unknown'];
  const kind = allowedKinds.includes(input.kind as SourceKind) ? input.kind as SourceKind : 'unknown';
  const rawProcessId = input.process_id ?? input.processId;
  let processId: number | undefined;
  if (rawProcessId !== undefined && rawProcessId !== null) {
    if (typeof rawProcessId !== 'number' || !Number.isInteger(rawProcessId) || rawProcessId <= 0) {
      throw new Error('source.process_id must be a positive integer');
    }
    processId = rawProcessId;
  }

  return {
    kind,
    processId,
    windowTitle: optionalString(input.window_title ?? input.windowTitle, 'source.window_title', 512),
    workspace: optionalString(input.workspace, 'source.workspace', 1024),
    deeplink: optionalString(input.deeplink, 'source.deeplink', 2048),
  };
}

export function normalizeEvent(value: unknown): NormalizeResult {
  try {
    const input = record(value);
    if (!input) return { ok: false, error: 'Event body must be a JSON object' };

    const state = input.state;
    if (!isAgentState(state)) return { ok: false, error: 'state is not supported' };

    const occurredAt = requiredString(input.occurred_at ?? input.occurredAt, 'occurred_at', 64);
    const timestamp = Date.parse(occurredAt);
    if (!Number.isFinite(timestamp)) return { ok: false, error: 'occurred_at must be a valid date-time' };

    const event: AgentEvent = {
      eventId: requiredString(input.event_id ?? input.eventId, 'event_id', 160),
      agent: requiredString(input.agent, 'agent', 80).toLowerCase(),
      sessionId: requiredString(input.session_id ?? input.sessionId, 'session_id', 240),
      state,
      occurredAt: new Date(timestamp).toISOString(),
      title: requiredString(input.title, 'title', 240),
      summary: optionalString(input.summary, 'summary', 4000),
      project: parseProject(input.project),
      source: parseSource(input.source),
    };

    return { ok: true, event };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid event' };
  }
}
