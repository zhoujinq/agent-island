/** v0.3.0 adapter observability counters (in-memory, exposed on GET /v1/stats and GET /v1/adapters). */

export interface AdapterMetrics {
  adapterAcceptedEvents: number;
  rejectedEvents: number;
  ignoredEvents: number;
  jsonlLinesRead: number;
  jsonlMalformedLines: number;
  jsonlRotations: number;
  jsonlTruncations: number;
  notificationsDispatched: number;
  notificationsSuppressed: number;
}

export function createAdapterMetrics(): AdapterMetrics {
  return {
    adapterAcceptedEvents: 0,
    rejectedEvents: 0,
    ignoredEvents: 0,
    jsonlLinesRead: 0,
    jsonlMalformedLines: 0,
    jsonlRotations: 0,
    jsonlTruncations: 0,
    notificationsDispatched: 0,
    notificationsSuppressed: 0,
  };
}

export class AdapterObservability {
  private metrics: AdapterMetrics = createAdapterMetrics();

  increment(key: keyof AdapterMetrics, by = 1): void {
    this.metrics[key] += by;
  }

  snapshot(): AdapterMetrics {
    return { ...this.metrics };
  }
}
