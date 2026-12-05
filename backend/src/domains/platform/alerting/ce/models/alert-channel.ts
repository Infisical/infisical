import { randomUUID } from "node:crypto";

import { AlertChannelType, AlertPrincipalType, DIRECTED_ALERT_CHANNEL_TYPES } from "./enums";

export type TChannelRecipient = { principalType: AlertPrincipalType; principalId: string };

export type TAlertChannelCreator = { actorId: string | null; actorType: string };

export type TAlertChannelRecord = {
  id: string;
  orgId: string;
  projectId: string | null;
  name: string;
  channelType: AlertChannelType;
  // The channel's settings, encrypted with the project's SecretManager key, or the org's key for an org alert.
  encryptedConfig: Buffer;
  // Set for a Slack app channel, so deleting the integration removes the channel.
  workflowIntegrationId: string | null;
  enabled: boolean;
  createdBy: TAlertChannelCreator;
  recipients: TChannelRecipient[];
  createdAt: Date;
  updatedAt: Date;
};

export type TNewAlertChannel = Omit<
  TAlertChannelRecord,
  "id" | "enabled" | "recipients" | "createdAt" | "updatedAt"
> & {
  enabled?: boolean;
  recipients?: TChannelRecipient[];
};

// Undefined leaves a field as it is.
export type TAlertChannelChange = {
  name?: string;
  enabled?: boolean;
  encryptedConfig?: Buffer;
  workflowIntegrationId?: string | null;
  recipients?: TChannelRecipient[];
};

// Where one alert delivers: an email list, a Slack channel, a webhook. Stored in alert_channels and
// alert_channel_recipients. A channel belongs to one alert, through alert_channel_memberships.
export class AlertChannel {
  private constructor(private readonly record: TAlertChannelRecord) {}

  static create(input: TNewAlertChannel, now: Date = new Date()): AlertChannel {
    return new AlertChannel({
      ...input,
      id: randomUUID(),
      enabled: input.enabled ?? true,
      recipients: [...(input.recipients ?? [])],
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TAlertChannelRecord): AlertChannel {
    return new AlertChannel({ ...record, recipients: [...record.recipients] });
  }

  static isDirectedType(channelType: string): boolean {
    return DIRECTED_ALERT_CHANNEL_TYPES.includes(channelType);
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get projectId(): string | null {
    return this.record.projectId;
  }

  get name(): string {
    return this.record.name;
  }

  get channelType(): AlertChannelType {
    return this.record.channelType;
  }

  get encryptedConfig(): Buffer {
    return this.record.encryptedConfig;
  }

  get workflowIntegrationId(): string | null {
    return this.record.workflowIntegrationId;
  }

  get enabled(): boolean {
    return this.record.enabled;
  }

  get createdBy(): TAlertChannelCreator {
    return this.record.createdBy;
  }

  get recipients(): TChannelRecipient[] {
    return [...this.record.recipients];
  }

  get createdAt(): Date {
    return this.record.createdAt;
  }

  get updatedAt(): Date {
    return this.record.updatedAt;
  }

  // An email channel addresses principals, so it cannot deliver without recipients.
  isDirected(): boolean {
    return AlertChannel.isDirectedType(this.record.channelType);
  }

  change(change: TAlertChannelChange): void {
    if (change.name !== undefined) this.record.name = change.name;
    if (change.enabled !== undefined) this.record.enabled = change.enabled;
    if (change.encryptedConfig !== undefined) this.record.encryptedConfig = change.encryptedConfig;
    if (change.workflowIntegrationId !== undefined) this.record.workflowIntegrationId = change.workflowIntegrationId;
    if (change.recipients !== undefined) this.record.recipients = [...change.recipients];
  }

  // Drops the principals' rows. A directed channel left with nobody is disabled, since it can no longer deliver.
  // Returns whether anything was removed.
  removeRecipients(principalType: AlertPrincipalType, principalIds: string[]): boolean {
    const removing = new Set(principalIds);
    const kept = this.record.recipients.filter(
      (recipient) => recipient.principalType !== principalType || !removing.has(recipient.principalId)
    );
    if (kept.length === this.record.recipients.length) return false;
    this.record.recipients = kept;
    if (this.isDirected() && kept.length === 0) this.record.enabled = false;
    return true;
  }

  // A copy for another alert in the same project. The config stays encrypted, which is only valid because both
  // alerts share the project's key.
  copy(now: Date = new Date()): AlertChannel {
    return new AlertChannel({
      ...this.record,
      id: randomUUID(),
      recipients: [...this.record.recipients],
      createdAt: now,
      updatedAt: now
    });
  }

  toJSON(): TAlertChannelRecord {
    return { ...this.record, recipients: [...this.record.recipients] };
  }
}
