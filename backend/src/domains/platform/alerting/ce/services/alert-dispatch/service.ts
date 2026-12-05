import { AlertDispatchOutcome } from "@app/lib/telemetry/metrics";

import { Alert } from "../../models/alert";
import { TAlertEventScope, TDeliveredTarget } from "../dependencies";

export type TAlertEventInput = {
  eventId: string;
  eventType: string;
  occurredAt: Date;
  targetIds: string[];
  payload: Record<string, unknown>;
};

// The AlertDispatch queue job.
export type TAlertDispatchJob = { alertId: string; scheduledAt?: string };

// Runs alerts and records what they delivered.
export type TAlertDispatchService = {
  // The daily cron: queues one AlertDispatch job per enabled alert of every registered resource type, then prunes
  // history and stored Slack messages older than ALERT_HISTORY_RETENTION_DAYS.
  runDailyProcessing(): Promise<void>;
  // One AlertDispatch job: loads the alert (gone or pending project deletion reads as AlertNotFound), runs it and
  // records the outcome metric.
  runDispatchJob(job: TAlertDispatchJob): Promise<AlertDispatchOutcome>;
  // A scheduled run of one alert as of `asOf`.
  runAlert(alert: Alert, input: { asOf: Date }): Promise<AlertDispatchOutcome>;
  // Enabled alerts an event reaches, alerts whose project is pending deletion left out. Reads the primary.
  listEnabledAlertsForEvent(scope: TAlertEventScope): Promise<Alert[]>;
  // One alert for one event. Channels that already delivered this event are skipped, so a retry never sends twice.
  runAlertForEvent(alert: Alert, input: TAlertEventInput): Promise<AlertDispatchOutcome>;
  // For a provider whose scan orders by delivery: targets delivered on every one of `channelIds` within the kept
  // history (ALERT_HISTORY_RETENTION_DAYS), each with its last delivery and whether all channels delivered since
  // `since`.
  listDeliveredTargets(input: { alertId: string; channelIds: string[]; since: Date }): Promise<TDeliveredTarget[]>;
};
