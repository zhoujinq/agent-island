import { ADAPTER_SOURCES, isAdapterSource, mapAdapterPayload } from '../../shared/adapters';
import type { AdapterSource } from '../../shared/adapters';
import type { IngestResult, SessionStore } from '../core/store';
import type { AdapterObservability } from './observability';

export interface WebhookResponse {
  status: number;
  body: Record<string, unknown>;
  ingest?: IngestResult;
}

const ADAPTER_PATH = /^\/v1\/adapters\/([^/]*)$/;

export function parseAdapterPath(pathname: string): { matched: boolean; source: string } {
  const match = ADAPTER_PATH.exec(pathname);
  if (!match) return { matched: false, source: '' };
  let source = match[1];
  try {
    source = decodeURIComponent(source);
  } catch {
    // Keep the raw segment; it will fail the source enum check.
  }
  return { matched: true, source };
}

/**
 * Handles POST /v1/adapters/:source. Never throws: any unexpected failure is
 * converted into a structured 400 so the daemon keeps serving.
 */
export class WebhookIngressAdapter {
  constructor(
    private readonly store: SessionStore,
    private readonly observability: AdapterObservability,
    private readonly now: () => number = Date.now,
  ) {}

  handle(source: string, payload: unknown): WebhookResponse {
    try {
      if (!isAdapterSource(source)) {
        this.observability.increment('rejectedEvents');
        return {
          status: 404,
          body: {
            ok: false,
            error: 'Unknown adapter source',
            issues: [{ path: ':source', code: 'enum', message: `source must be one of ${ADAPTER_SOURCES.join(', ')}` }],
            supported_sources: [...ADAPTER_SOURCES],
          },
        };
      }

      const mapped = mapAdapterPayload(source, payload, { now: this.now() });
      if (!mapped.ok) {
        this.observability.increment('rejectedEvents');
        return {
          status: 400,
          body: { ok: false, source, error: mapped.error, issues: mapped.issues },
        };
      }
      if (mapped.status === 'ignored') {
        this.observability.increment('ignoredEvents');
        return { status: 202, body: { ok: true, source, status: 'ignored', reason: mapped.reason } };
      }

      const ingest = this.store.ingest(mapped.wire);
      if (!ingest.ok) {
        this.observability.increment('rejectedEvents');
        return {
          status: 400,
          body: {
            ok: false,
            source,
            error: ingest.error,
            issues: [{ path: '$', code: 'type', message: ingest.error }],
          },
        };
      }
      this.observability.increment('adapterAcceptedEvents');
      return {
        status: 200,
        ingest,
        body: {
          ok: true,
          source: mapped.source satisfies AdapterSource,
          canonical: mapped.canonical,
          status: ingest.status,
          session_id: mapped.event.sessionId,
          state: mapped.event.state,
          event: mapped.wire,
        },
      };
    } catch (error) {
      this.observability.increment('rejectedEvents');
      return {
        status: 400,
        body: {
          ok: false,
          source,
          error: 'Adapter failed to process payload',
          issues: [{ path: '$', code: 'type', message: error instanceof Error ? error.message : 'unknown error' }],
        },
      };
    }
  }
}
