/* eslint-disable class-methods-use-this */
import {
  auditLogPersistDurationHistogram,
  auditLogStreamDeliveryDurationHistogram,
  auditLogStreamDeliveryExhaustedCounter
} from "@app/lib/telemetry/metrics";

import type {
  TAuditLogIngestionMetrics,
  TAuditLogStorageBackend,
  TStreamDeliveryMetrics
} from "../../services/dependencies";

export class OtelMetricsClient implements TAuditLogIngestionMetrics, TStreamDeliveryMetrics {
  recordPersisted({
    backend,
    outcome,
    seconds
  }: {
    backend: TAuditLogStorageBackend;
    outcome: "success" | "failure";
    seconds: number;
  }): void {
    auditLogPersistDurationHistogram.record(seconds, { "audit_log.backend": backend, outcome });
  }

  recordDelivery({
    provider,
    outcome,
    seconds
  }: {
    provider: string;
    outcome: "success" | "failure";
    seconds: number;
  }): void {
    auditLogStreamDeliveryDurationHistogram.record(seconds, { "audit_log_stream.provider": provider, outcome });
  }

  // No provider attribute at all when it is unknown: a "null" value would show up as a provider of its own.
  recordDropped({ streamId, provider, count }: { streamId: string; provider: string | null; count: number }): void {
    auditLogStreamDeliveryExhaustedCounter.add(count, {
      "audit_log_stream.id": streamId,
      ...(provider && { "audit_log_stream.provider": provider })
    });
  }
}
