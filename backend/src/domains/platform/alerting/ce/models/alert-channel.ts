import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { ChannelRecipients, TChannelRecipientRecord } from "./channel-recipients";
import { AlertChannelType, DIRECTED_ALERT_CHANNEL_TYPES } from "./enums";

export type TAlertChannelRecord = {
  id: string;
  orgId: string;
  projectId: string | null;
  name: string;
  channelType: AlertChannelType;
  // The channel's settings, encrypted with the project's SecretManager key, or the org's key for an org alert.
  encryptedConfig: Buffer;
  // Set for a Slack app channel. Deleting the integration sets it to null (FK SET NULL); the channel stays.
  workflowIntegrationId: string | null;
  enabled: boolean;
  createdByActorId: string | null;
  createdByActorType: string;
  recipients: TChannelRecipientRecord[];
  // Set by the database; create() fills them with the current time until the store returns the written row.
  createdAt: Date;
  updatedAt: Date;
};

const isDirected = (channelType: string) => DIRECTED_ALERT_CHANNEL_TYPES.includes(channelType);

// A directed channel (email) addresses principals, so it needs at least one; the others take none.
const assertRecipientsFit = (channelType: string, recipients: ChannelRecipients) => {
  if (!isDirected(channelType) && recipients.size > 0) {
    throw new RuleViolationError({ message: `${channelType} channels do not take recipients` });
  }
  if (isDirected(channelType) && recipients.size === 0) {
    throw new RuleViolationError({ message: `${channelType} channels require at least one recipient` });
  }
};

// Where one alert delivers: an email list, a Slack channel, a webhook. Stored in alert_channels and
// alert_channel_recipients, and attached to its alert through alert_channel_memberships.
export class AlertChannel {
  // Only a channel whose recipients were replaced rewrites its recipient rows on save, so an edit that leaves them
  // alone can't put back a recipient that cleanup removed after this channel was read.
  private recipientsReplaced = false;

  private constructor(
    readonly id: string,
    readonly orgId: string,
    readonly projectId: string | null,
    private currentName: string,
    readonly channelType: AlertChannelType,
    private currentEncryptedConfig: Buffer,
    private currentWorkflowIntegrationId: string | null,
    private currentEnabled: boolean,
    readonly createdByActorId: string | null,
    readonly createdByActorType: string,
    private currentRecipients: ChannelRecipients,
    readonly createdAt: Date,
    readonly updatedAt: Date
  ) {}

  static create(input: {
    orgId: string;
    projectId: string | null;
    name: string;
    channelType: AlertChannelType;
    encryptedConfig: Buffer;
    workflowIntegrationId: string | null;
    enabled?: boolean;
    createdByActorId: string | null;
    createdByActorType: string;
    recipients: ChannelRecipients;
  }): AlertChannel {
    assertRecipientsFit(input.channelType, input.recipients);
    const now = new Date();
    return new AlertChannel(
      randomUUID(),
      input.orgId,
      input.projectId,
      input.name,
      input.channelType,
      input.encryptedConfig,
      input.workflowIntegrationId,
      input.enabled ?? true,
      input.createdByActorId,
      input.createdByActorType,
      input.recipients,
      now,
      now
    );
  }

  static restore(record: TAlertChannelRecord): AlertChannel {
    return new AlertChannel(
      record.id,
      record.orgId,
      record.projectId,
      record.name,
      record.channelType,
      record.encryptedConfig,
      record.workflowIntegrationId,
      record.enabled,
      record.createdByActorId,
      record.createdByActorType,
      ChannelRecipients.restore(record.recipients),
      record.createdAt,
      record.updatedAt
    );
  }

  // Checked on a requested channel before its config is parsed, so this error comes first.
  static assertRecipientsFit(channelType: string, recipients: ChannelRecipients): void {
    assertRecipientsFit(channelType, recipients);
  }

  get name(): string {
    return this.currentName;
  }

  get encryptedConfig(): Buffer {
    return Buffer.from(this.currentEncryptedConfig);
  }

  get workflowIntegrationId(): string | null {
    return this.currentWorkflowIntegrationId;
  }

  get enabled(): boolean {
    return this.currentEnabled;
  }

  get recipients(): ChannelRecipients {
    return this.currentRecipients;
  }

  get hasReplacedRecipients(): boolean {
    return this.recipientsReplaced;
  }

  isDirected(): boolean {
    return isDirected(this.channelType);
  }

  rename(name: string): void {
    this.currentName = name;
  }

  enable(): void {
    this.currentEnabled = true;
  }

  disable(): void {
    this.currentEnabled = false;
  }

  // The config is already parsed, permission-checked and encrypted by the caller.
  changeConfig(encryptedConfig: Buffer, workflowIntegrationId: string | null): void {
    this.currentEncryptedConfig = Buffer.from(encryptedConfig);
    this.currentWorkflowIntegrationId = workflowIntegrationId;
  }

  replaceRecipients(recipients: ChannelRecipients): void {
    assertRecipientsFit(this.channelType, recipients);
    this.currentRecipients = recipients;
    this.recipientsReplaced = true;
  }

  // A copy for another alert in the same project. The config stays encrypted, which is only valid because both
  // alerts share the project's key.
  copy(): AlertChannel {
    const now = new Date();
    return new AlertChannel(
      randomUUID(),
      this.orgId,
      this.projectId,
      this.currentName,
      this.channelType,
      Buffer.from(this.currentEncryptedConfig),
      this.currentWorkflowIntegrationId,
      this.currentEnabled,
      this.createdByActorId,
      this.createdByActorType,
      this.currentRecipients,
      now,
      now
    );
  }

  toJSON(): TAlertChannelRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      projectId: this.projectId,
      name: this.currentName,
      channelType: this.channelType,
      encryptedConfig: Buffer.from(this.currentEncryptedConfig),
      workflowIntegrationId: this.currentWorkflowIntegrationId,
      enabled: this.currentEnabled,
      createdByActorId: this.createdByActorId,
      createdByActorType: this.createdByActorType,
      recipients: this.currentRecipients.toJSON(),
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
