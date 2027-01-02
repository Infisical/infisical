/* eslint-disable class-methods-use-this */
import {
  isTelemetryEnabled,
  ProductAnalyticsDropReason,
  recordProductAnalyticsBacklogMetric,
  recordProductAnalyticsDroppedMetric,
  recordProductAnalyticsPublishedMetric
} from "@app/lib/telemetry/metrics";

import type { TAggregationDropReason, TProductAnalyticsMetrics } from "../../services/dependencies";

const DROP_REASONS: Record<TAggregationDropReason, ProductAnalyticsDropReason> = {
  retention: ProductAnalyticsDropReason.Retention,
  unparseable: ProductAnalyticsDropReason.Unparseable,
  rejected: ProductAnalyticsDropReason.Rejected
};

export class OtelMetricsClient implements TProductAnalyticsMetrics {
  isExported(): boolean {
    return isTelemetryEnabled();
  }

  recordPublished(input: { eventType: string; count: number }): void {
    recordProductAnalyticsPublishedMetric(input);
  }

  recordDropped({ reason, ...input }: { eventType: string; reason: TAggregationDropReason; count: number }): void {
    recordProductAnalyticsDroppedMetric({ ...input, reason: DROP_REASONS[reason] });
  }

  recordBacklog(input: { eventType: string; backlog: number }): void {
    recordProductAnalyticsBacklogMetric(input);
  }
}
