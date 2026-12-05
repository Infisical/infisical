import { randomUUID } from "node:crypto";

import { AlertRunStatus } from "./enums";

export type TAlertHistoryEntryRecord = {
  id: string;
  alertId: string;
  // The outbox event that fired the run, null for a scheduled run.
  eventId: string | null;
  status: AlertRunStatus;
  // Set by the database when the entry is written.
  triggeredAt: Date | null;
  // One row per target and channel.
  deliveries: { targetId: string; channelId: string; channelType: string; status: AlertRunStatus }[];
};

// One run of an alert and what each channel delivered. Append only; stored in alert_history and alert_history_target,
// and pruned after ALERT_HISTORY_RETENTION_DAYS.
export class AlertHistoryEntry {
  private constructor(
    readonly id: string,
    readonly alertId: string,
    readonly eventId: string | null,
    readonly status: AlertRunStatus,
    readonly triggeredAt: Date | null,
    private readonly runDeliveries: TAlertHistoryEntryRecord["deliveries"]
  ) {}

  static create(input: Omit<TAlertHistoryEntryRecord, "id" | "eventId" | "triggeredAt"> & { eventId?: string | null }) {
    return AlertHistoryEntry.restore({ ...input, id: randomUUID(), eventId: input.eventId ?? null, triggeredAt: null });
  }

  static restore(record: TAlertHistoryEntryRecord): AlertHistoryEntry {
    return new AlertHistoryEntry(
      record.id,
      record.alertId,
      record.eventId,
      record.status,
      record.triggeredAt,
      record.deliveries.map((delivery) => ({ ...delivery }))
    );
  }

  get deliveries(): TAlertHistoryEntryRecord["deliveries"] {
    return this.runDeliveries.map((delivery) => ({ ...delivery }));
  }

  toJSON(): TAlertHistoryEntryRecord {
    return {
      id: this.id,
      alertId: this.alertId,
      eventId: this.eventId,
      status: this.status,
      triggeredAt: this.triggeredAt,
      deliveries: this.deliveries
    };
  }
}
