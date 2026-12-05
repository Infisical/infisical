import { randomUUID } from "node:crypto";

import { AlertRunStatus } from "./enums";

// One target's delivery on one channel during a run.
export type TAlertTargetDelivery = {
  targetId: string;
  channelId: string;
  channelType: string;
  status: AlertRunStatus;
};

export type TAlertHistoryEntryRecord = {
  id: string;
  alertId: string;
  // The outbox event that fired the run, null for a scheduled run.
  eventId: string | null;
  status: AlertRunStatus;
  // Set by the database when the entry is written.
  triggeredAt: Date | null;
  deliveries: TAlertTargetDelivery[];
};

// One run of an alert and what each channel delivered. Append only; stored in alert_history and alert_history_target,
// and pruned after ALERT_HISTORY_RETENTION_DAYS.
export class AlertHistoryEntry {
  private constructor(private readonly record: TAlertHistoryEntryRecord) {}

  static create(input: {
    alertId: string;
    eventId?: string | null;
    status: AlertRunStatus;
    deliveries: TAlertTargetDelivery[];
  }): AlertHistoryEntry {
    return new AlertHistoryEntry({
      id: randomUUID(),
      alertId: input.alertId,
      eventId: input.eventId ?? null,
      status: input.status,
      triggeredAt: null,
      deliveries: [...input.deliveries]
    });
  }

  static restore(record: TAlertHistoryEntryRecord): AlertHistoryEntry {
    return new AlertHistoryEntry({ ...record, deliveries: [...record.deliveries] });
  }

  get id(): string {
    return this.record.id;
  }

  get alertId(): string {
    return this.record.alertId;
  }

  get eventId(): string | null {
    return this.record.eventId;
  }

  get status(): AlertRunStatus {
    return this.record.status;
  }

  get triggeredAt(): Date | null {
    return this.record.triggeredAt;
  }

  get deliveries(): TAlertTargetDelivery[] {
    return [...this.record.deliveries];
  }

  toJSON(): TAlertHistoryEntryRecord {
    return { ...this.record, deliveries: [...this.record.deliveries] };
  }
}
