/** v0.3.0 / v0.4.0 adapter & notification bridge observability counters (in-memory, exposed on GET /v1/stats and GET /v1/adapters). */

export interface AdapterMetrics {
  adapterAcceptedEvents: number;
  rejectedEvents: number;
  ignoredEvents: number;
  jsonlLinesRead: number;
  jsonlMalformedLines: number;
  jsonlRotations: number;
  jsonlTruncations: number;
  notificationsDispatched: number;
  notificationsSent: number;
  notificationsDryRun: number;
  notificationsSuppressed: number;
}

export interface NotificationBridgeStats {
  enabled: boolean;
  sent: number;
  suppressed: number;
  dryRun: number;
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
    notificationsSent: 0,
    notificationsDryRun: 0,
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

  notificationBridgeStats(enabled: boolean): NotificationBridgeStats {
    return {
      enabled,
      sent: this.metrics.notificationsSent,
      suppressed: this.metrics.notificationsSuppressed,
      dryRun: this.metrics.notificationsDryRun,
    };
  }
}
