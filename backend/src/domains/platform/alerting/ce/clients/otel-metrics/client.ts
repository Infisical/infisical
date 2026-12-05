/* eslint-disable class-methods-use-this */
import { AlertDispatchOutcome, recordAlertDispatchOutcomeMetric } from "@app/lib/telemetry/metrics";

import { TAlertingMetrics } from "../../services/dependencies";

export class OtelMetricsClient implements TAlertingMetrics {
  recordDispatchOutcome(params: { resourceType: string; outcome: AlertDispatchOutcome }): void {
    recordAlertDispatchOutcomeMetric(params);
  }
}
