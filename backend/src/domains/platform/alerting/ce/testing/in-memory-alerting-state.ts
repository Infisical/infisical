import { DatabaseError } from "@app/lib/errors";

import { TAlertRecord } from "../models/alert";
import { TAlertChannelRecord } from "../models/alert-channel";
import { TChannelRecipientRecord } from "../models/channel-recipients";
import { DIRECTED_ALERT_CHANNEL_TYPES } from "../models/enums";

export type TStoredAlert = Omit<TAlertRecord, "channelIds">;
export type TStoredChannel = Omit<TAlertChannelRecord, "recipients">;
export type TStoredRecipient = TChannelRecipientRecord & { channelId: string };
type TStoredMembership = { alertId: string; channelId: string; createdAt: Date };

type TState = {
  alerts: TStoredAlert[];
  channels: TStoredChannel[];
  recipients: TStoredRecipient[];
  memberships: TStoredMembership[];
  lastTime: number;
};

// What jsonb keeps of a value.
export const asJsonb = (value: unknown): unknown =>
  value === null || value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);

const copyAlert = (alert: TStoredAlert): TStoredAlert => ({
  ...alert,
  condition: asJsonb(alert.condition),
  createdAt: new Date(alert.createdAt),
  updatedAt: new Date(alert.updatedAt)
});

const copyChannel = (channel: TStoredChannel): TStoredChannel => ({
  ...channel,
  encryptedConfig: Buffer.from(channel.encryptedConfig),
  createdAt: new Date(channel.createdAt),
  updatedAt: new Date(channel.updatedAt)
});

const compareText = (a: string, b: string) => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

// Postgres orders by createdAt then id; one statement's rows share createdAt.
export const oldestFirst = <T extends { createdAt: Date; id: string }>(rows: T[]): T[] =>
  [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || compareText(a.id, b.id));

export const compareRecipients = (a: TStoredRecipient, b: TStoredRecipient) =>
  compareText(a.channelId, b.channelId) ||
  compareText(a.principalType, b.principalType) ||
  compareText(a.principalId, b.principalId);

const foreignKeyViolation = (name: string) =>
  new DatabaseError({ error: Object.assign(new Error("foreign key violation"), { code: "23503" }), name });

// The tables InMemoryAlertStore and InMemoryAlertChannelStore share, with the foreign keys and cascades Postgres
// applies between them.
export class InMemoryAlertingState {
  alerts = new Map<string, TStoredAlert>();

  channels = new Map<string, TStoredChannel>();

  recipients: TStoredRecipient[] = [];

  private memberships: TStoredMembership[] = [];

  private lastTime = 0;

  // Strictly increasing, like the timestamps of separate statements, so a save always moves updatedAt.
  now(): Date {
    this.lastTime = Math.max(Date.now(), this.lastTime + 1);
    return new Date(this.lastTime);
  }

  snapshot(): unknown {
    const state: TState = {
      alerts: [...this.alerts.values()].map(copyAlert),
      channels: [...this.channels.values()].map(copyChannel),
      recipients: this.recipients.map((recipient) => ({ ...recipient })),
      memberships: this.memberships.map((membership) => ({ ...membership })),
      lastTime: this.lastTime
    };
    return state;
  }

  restore(snapshot: unknown) {
    const state = snapshot as TState;
    this.alerts = new Map(state.alerts.map((alert) => [alert.id, copyAlert(alert)]));
    this.channels = new Map(state.channels.map((channel) => [channel.id, copyChannel(channel)]));
    this.recipients = state.recipients.map((recipient) => ({ ...recipient }));
    this.memberships = state.memberships.map((membership) => ({ ...membership }));
    this.lastTime = state.lastTime;
  }

  readAlert(id: string): TStoredAlert | undefined {
    const alert = this.alerts.get(id);
    return alert ? copyAlert(alert) : undefined;
  }

  readChannel(id: string): TStoredChannel | undefined {
    const channel = this.channels.get(id);
    return channel ? copyChannel(channel) : undefined;
  }

  channelIdsOf(alertId: string): string[] {
    return this.memberships
      .filter((membership) => membership.alertId === alertId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || compareText(a.channelId, b.channelId))
      .map((membership) => membership.channelId);
  }

  alertIdsOf(channelId: string): string[] {
    return this.memberships
      .filter((membership) => membership.channelId === channelId)
      .map((membership) => membership.alertId);
  }

  recipientsOf(channelId: string): TChannelRecipientRecord[] {
    return this.recipients
      .filter((recipient) => recipient.channelId === channelId)
      .sort(compareRecipients)
      .map(({ principalType, principalId }) => ({ principalType, principalId }));
  }

  hasEnabledChannel(alertId: string): boolean {
    return this.channelIdsOf(alertId).some((channelId) => this.channels.get(channelId)?.enabled);
  }

  // Attaches the listed channels that exist, skipping ones already attached, in one statement.
  attachExistingChannels(alertId: string, channelIds: string[]) {
    const createdAt = this.now();
    const attached = new Set(this.channelIdsOf(alertId));
    [...new Set(channelIds)]
      .filter((channelId) => this.channels.has(channelId) && !attached.has(channelId))
      .forEach((channelId) => this.memberships.push({ alertId, channelId, createdAt }));
  }

  detachChannelsNotIn(alertId: string, channelIds: string[]) {
    this.memberships = this.memberships.filter(
      (membership) => membership.alertId !== alertId || channelIds.includes(membership.channelId)
    );
  }

  insertMembership(alertId: string, channelId: string, name: string) {
    if (!this.alerts.has(alertId) || !this.channels.has(channelId)) throw foreignKeyViolation(name);
    this.memberships.push({ alertId, channelId, createdAt: this.now() });
  }

  insertRecipients(channelId: string, recipients: TChannelRecipientRecord[], name: string) {
    const keys = new Set(
      this.recipients
        .filter((recipient) => recipient.channelId === channelId)
        .map((r) => `${r.principalType}:${r.principalId}`)
    );
    recipients.forEach((recipient) => {
      const key = `${recipient.principalType}:${recipient.principalId}`;
      if (keys.has(key)) {
        throw new DatabaseError({ error: Object.assign(new Error("duplicate recipient"), { code: "23505" }), name });
      }
      keys.add(key);
    });
    recipients.forEach((recipient) => this.recipients.push({ channelId, ...recipient }));
  }

  deleteAlerts(ids: string[]): number {
    const doomed = ids.filter((id) => this.alerts.has(id));
    doomed.forEach((id) => this.alerts.delete(id));
    this.memberships = this.memberships.filter((membership) => !doomed.includes(membership.alertId));
    return doomed.length;
  }

  deleteChannels(ids: string[]) {
    ids.forEach((id) => this.channels.delete(id));
    this.memberships = this.memberships.filter((membership) => !ids.includes(membership.channelId));
    this.recipients = this.recipients.filter((recipient) => !ids.includes(recipient.channelId));
  }

  // Removes the matching recipient rows and returns them.
  deleteRecipientsWhere(predicate: (recipient: TStoredRecipient) => boolean): TStoredRecipient[] {
    const deleted = this.recipients.filter(predicate);
    this.recipients = this.recipients.filter((recipient) => !predicate(recipient));
    return deleted;
  }

  disableChannelsWithoutRecipients(channelIds: string[]) {
    const updatedAt = this.now();
    [...new Set(channelIds)].forEach((channelId) => {
      const channel = this.channels.get(channelId);
      if (!channel || !channel.enabled || !DIRECTED_ALERT_CHANNEL_TYPES.includes(channel.channelType)) return;
      if (this.recipients.some((recipient) => recipient.channelId === channelId)) return;
      this.channels.set(channelId, { ...channel, enabled: false, updatedAt });
    });
  }
}
