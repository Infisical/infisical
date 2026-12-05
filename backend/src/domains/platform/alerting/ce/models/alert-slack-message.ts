import { randomUUID } from "node:crypto";

export type TAlertSlackMessageRecord = {
  id: string;
  orgId: string;
  // Null once the alert was deleted; the channel's config and project are then kept in the detached fields.
  alertId: string | null;
  alertChannelId: string | null;
  workflowIntegrationId: string;
  slackChannelId: string;
  messageTs: string;
  resourceType: string;
  targetId: string;
  // The posted message, encrypted with the org's data key, so a later edit can restate it.
  encryptedMessage: Buffer;
  detachedEncryptedConfig: Buffer | null;
  detachedProjectId: string | null;
  createdAt: Date;
};

// A Slack app message an alert posted about a target, kept so a later event (a request closing) can edit it in place.
// Stored in alert_slack_messages and pruned after ALERT_HISTORY_RETENTION_DAYS.
export class AlertSlackMessage {
  private constructor(
    readonly id: string,
    readonly orgId: string,
    readonly alertId: string | null,
    readonly alertChannelId: string | null,
    readonly workflowIntegrationId: string,
    readonly slackChannelId: string,
    readonly messageTs: string,
    readonly resourceType: string,
    readonly targetId: string,
    private readonly message: Buffer,
    private readonly detachedConfig: Buffer | null,
    readonly detachedProjectId: string | null,
    readonly createdAt: Date
  ) {}

  static create(input: {
    orgId: string;
    alertId: string;
    alertChannelId: string;
    workflowIntegrationId: string;
    slackChannelId: string;
    messageTs: string;
    resourceType: string;
    targetId: string;
    encryptedMessage: Buffer;
  }): AlertSlackMessage {
    return AlertSlackMessage.restore({
      ...input,
      id: randomUUID(),
      detachedEncryptedConfig: null,
      detachedProjectId: null,
      createdAt: new Date()
    });
  }

  static restore(record: TAlertSlackMessageRecord): AlertSlackMessage {
    return new AlertSlackMessage(
      record.id,
      record.orgId,
      record.alertId,
      record.alertChannelId,
      record.workflowIntegrationId,
      record.slackChannelId,
      record.messageTs,
      record.resourceType,
      record.targetId,
      Buffer.from(record.encryptedMessage),
      record.detachedEncryptedConfig ? Buffer.from(record.detachedEncryptedConfig) : null,
      record.detachedProjectId,
      record.createdAt
    );
  }

  get encryptedMessage(): Buffer {
    return Buffer.from(this.message);
  }

  get detachedEncryptedConfig(): Buffer | null {
    return this.detachedConfig ? Buffer.from(this.detachedConfig) : null;
  }

  // Its alert was deleted, and the channel's config was copied so the message can still be edited.
  isDetached(): boolean {
    return this.alertId === null && this.detachedConfig !== null;
  }

  toJSON(): TAlertSlackMessageRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      alertId: this.alertId,
      alertChannelId: this.alertChannelId,
      workflowIntegrationId: this.workflowIntegrationId,
      slackChannelId: this.slackChannelId,
      messageTs: this.messageTs,
      resourceType: this.resourceType,
      targetId: this.targetId,
      encryptedMessage: this.encryptedMessage,
      detachedEncryptedConfig: this.detachedEncryptedConfig,
      detachedProjectId: this.detachedProjectId,
      createdAt: this.createdAt
    };
  }
}
