import type { AgentEvent, AgentState, ProjectReference, SourceKind, SourceReference } from './types';
import { AGENT_STATES, isAgentState } from './types';

/**
 * v0.3.0 strict protocol validator.
 *
 * Unlike the lenient v1 normalizer (electron/core/events.ts), this validator
 * collects every problem, rejects prototype-pollution keys, enforces strict
 * ISO-8601 timestamps and bounds every string. It is shared by the daemon
 * (webhook ingress, JSONL watcher) and the browser protocol inspector.
 */

export interface ProtocolIssue {
  path: string;
  code:
    | 'not_object'
    | 'forbidden_key'
    | 'required'
    | 'type'
    | 'empty'
    | 'too_long'
    | 'enum'
    | 'invalid_timestamp'
    | 'range'
    | 'too_deep';
  message: string;
}

export type StrictValidationResult =
  | { ok: true; event: AgentEvent }
  | { ok: false; error: string; issues: ProtocolIssue[] };

export const PROTOCOL_LIMITS = {
  eventId: 160,
  agent: 80,
  sessionId: 240,
  title: 240,
  summary: 4000,
  projectName: 160,
  projectPath: 1024,
  windowTitle: 512,
  workspace: 1024,
  deeplink: 2048,
  timestamp: 64,
  maxDepth: 8,
  maxFutureSkewMs: 24 * 60 * 60 * 1000,
  minTimestampMs: Date.UTC(2000, 0, 1),
} as const;

export const SOURCE_KINDS: readonly SourceKind[] = [
  'windows-terminal',
  'vscode',
  'cursor',
  'application',
  'deeplink',
  'unknown',
];

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const ISO_8601 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Returns the path of the first dangerous key found, or null. */
export function findForbiddenKey(value: unknown, path = '$', depth = 0): string | null {
  if (depth > PROTOCOL_LIMITS.maxDepth) return `${path} (too deep)`;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findForbiddenKey(value[index], `${path}[${index}]`, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainRecord(value)) return null;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return `${path}.${key}`;
    const found = findForbiddenKey(value[key], `${path}.${key}`, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Parses JSON text and rejects prototype-pollution keys anywhere in the tree. */
export function safeJsonParse(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'Malformed JSON' };
  }
  const forbidden = findForbiddenKey(value);
  if (forbidden) return { ok: false, error: `Forbidden key at ${forbidden}` };
  return { ok: true, value };
}

export function validateIsoTimestamp(
  value: unknown,
  now = Date.now(),
): { ok: true; iso: string } | { ok: false; message: string } {
  if (typeof value !== 'string') return { ok: false, message: 'occurred_at must be a string' };
  if (value.length > PROTOCOL_LIMITS.timestamp) return { ok: false, message: 'occurred_at is too long' };
  const match = ISO_8601.exec(value);
  if (!match) return { ok: false, message: 'occurred_at must be an ISO-8601 date-time with timezone' };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const zone = match[8];
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) {
    return { ok: false, message: 'occurred_at has an impossible calendar date' };
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return { ok: false, message: 'occurred_at has an impossible clock time' };
  }
  if (zone !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59) {
      return { ok: false, message: 'occurred_at has an invalid timezone offset' };
    }
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return { ok: false, message: 'occurred_at is not a valid date-time' };
  if (ms < PROTOCOL_LIMITS.minTimestampMs) return { ok: false, message: 'occurred_at is before year 2000' };
  if (ms > now + PROTOCOL_LIMITS.maxFutureSkewMs) {
    return { ok: false, message: 'occurred_at is more than 24h in the future' };
  }
  return { ok: true, iso: new Date(ms).toISOString() };
}

function hasControlChars(value: string, allowNewlines = false): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x7f) return true;
    if (code < 0x20) {
      if (allowNewlines && (code === 0x0a || code === 0x09)) continue;
      return true;
    }
  }
  return false;
}

class IssueCollector {
  readonly issues: ProtocolIssue[] = [];

  add(path: string, code: ProtocolIssue['code'], message: string): void {
    this.issues.push({ path, code, message });
  }

  requiredString(value: unknown, path: string, maxLength: number): string | undefined {
    if (value === undefined || value === null) {
      this.add(path, 'required', `${path} is required`);
      return undefined;
    }
    if (typeof value !== 'string') {
      this.add(path, 'type', `${path} must be a string`);
      return undefined;
    }
    const normalized = value.trim();
    if (normalized.length === 0) {
      this.add(path, 'empty', `${path} must not be empty`);
      return undefined;
    }
    if (normalized.length > maxLength) {
      this.add(path, 'too_long', `${path} exceeds ${maxLength} characters`);
      return undefined;
    }
    if (hasControlChars(normalized)) {
      this.add(path, 'type', `${path} contains control characters`);
      return undefined;
    }
    return normalized;
  }

  optionalString(value: unknown, path: string, maxLength: number, allowNewlines = false): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      this.add(path, 'type', `${path} must be a string`);
      return undefined;
    }
    const normalized = value.trim();
    if (normalized.length === 0) return undefined;
    if (normalized.length > maxLength) {
      this.add(path, 'too_long', `${path} exceeds ${maxLength} characters`);
      return undefined;
    }
    if (hasControlChars(normalized, allowNewlines)) {
      this.add(path, 'type', `${path} contains control characters`);
      return undefined;
    }
    return normalized;
  }
}

function pick(input: Record<string, unknown>, snake: string, camel: string): unknown {
  return Object.hasOwn(input, snake) ? input[snake] : input[camel];
}

export function validateEventStrict(value: unknown, options: { now?: number } = {}): StrictValidationResult {
  const now = options.now ?? Date.now();
  if (!isPlainRecord(value)) {
    return {
      ok: false,
      error: 'Event body must be a JSON object',
      issues: [{ path: '$', code: 'not_object', message: 'Event body must be a JSON object' }],
    };
  }

  const forbidden = findForbiddenKey(value);
  if (forbidden) {
    const tooDeep = forbidden.endsWith('(too deep)');
    return {
      ok: false,
      error: 'Event contains a forbidden key',
      issues: [{
        path: forbidden,
        code: tooDeep ? 'too_deep' : 'forbidden_key',
        message: `Forbidden or unsafe key at ${forbidden}`,
      }],
    };
  }

  const collector = new IssueCollector();
  const eventId = collector.requiredString(pick(value, 'event_id', 'eventId'), 'event_id', PROTOCOL_LIMITS.eventId);
  const agent = collector.requiredString(value.agent, 'agent', PROTOCOL_LIMITS.agent);
  const sessionId = collector.requiredString(pick(value, 'session_id', 'sessionId'), 'session_id', PROTOCOL_LIMITS.sessionId);
  const title = collector.requiredString(value.title, 'title', PROTOCOL_LIMITS.title);
  const summary = collector.optionalString(value.summary, 'summary', PROTOCOL_LIMITS.summary, true);

  let state: AgentState | undefined;
  if (value.state === undefined || value.state === null) {
    collector.add('state', 'required', 'state is required');
  } else if (!isAgentState(value.state)) {
    collector.add('state', 'enum', `state must be one of ${AGENT_STATES.join(', ')}`);
  } else {
    state = value.state;
  }

  let occurredAt: string | undefined;
  const rawOccurredAt = pick(value, 'occurred_at', 'occurredAt');
  if (rawOccurredAt === undefined || rawOccurredAt === null) {
    collector.add('occurred_at', 'required', 'occurred_at is required');
  } else {
    const timestamp = validateIsoTimestamp(rawOccurredAt, now);
    if (timestamp.ok) occurredAt = timestamp.iso;
    else collector.add('occurred_at', typeof rawOccurredAt === 'string' ? 'invalid_timestamp' : 'type', timestamp.message);
  }

  let project: ProjectReference | undefined;
  if (value.project !== undefined && value.project !== null) {
    if (!isPlainRecord(value.project)) {
      collector.add('project', 'type', 'project must be an object');
    } else {
      const name = collector.optionalString(value.project.name, 'project.name', PROTOCOL_LIMITS.projectName);
      const path = collector.optionalString(value.project.path, 'project.path', PROTOCOL_LIMITS.projectPath);
      if (name || path) project = { name, path };
    }
  }

  let source: SourceReference | undefined;
  if (value.source !== undefined && value.source !== null) {
    if (!isPlainRecord(value.source)) {
      collector.add('source', 'type', 'source must be an object');
    } else {
      const raw = value.source;
      let kind: SourceKind = 'unknown';
      if (raw.kind !== undefined && raw.kind !== null) {
        if (typeof raw.kind !== 'string' || !SOURCE_KINDS.includes(raw.kind as SourceKind)) {
          collector.add('source.kind', 'enum', `source.kind must be one of ${SOURCE_KINDS.join(', ')}`);
        } else {
          kind = raw.kind as SourceKind;
        }
      }
      const rawPid = pick(raw, 'process_id', 'processId');
      let processId: number | undefined;
      if (rawPid !== undefined && rawPid !== null) {
        if (typeof rawPid !== 'number' || !Number.isSafeInteger(rawPid) || rawPid <= 0 || rawPid > 0x7fffffff) {
          collector.add('source.process_id', 'range', 'source.process_id must be a positive 32-bit integer');
        } else {
          processId = rawPid;
        }
      }
      source = {
        kind,
        processId,
        windowTitle: collector.optionalString(pick(raw, 'window_title', 'windowTitle'), 'source.window_title', PROTOCOL_LIMITS.windowTitle),
        workspace: collector.optionalString(raw.workspace, 'source.workspace', PROTOCOL_LIMITS.workspace),
        deeplink: collector.optionalString(raw.deeplink, 'source.deeplink', PROTOCOL_LIMITS.deeplink),
      };
    }
  }

  if (collector.issues.length > 0 || !eventId || !agent || !sessionId || !title || !state || !occurredAt) {
    return {
      ok: false,
      error: `Event failed protocol validation (${collector.issues.length} issue${collector.issues.length === 1 ? '' : 's'})`,
      issues: collector.issues,
    };
  }

  return {
    ok: true,
    event: {
      eventId,
      agent: agent.toLowerCase(),
      sessionId,
      state,
      occurredAt,
      title,
      summary,
      project,
      source,
    },
  };
}
