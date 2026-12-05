import { randomUUID } from "node:crypto";

export type TAlertSlackMessageRecord = {
  id: string;
  orgId: string;
  // Null once the alert was deleted while its message still needed an update.
  alertId: string | null;
  alertChannelId: string | null;
  workflowIntegrationId: string;
  slackChannelId: string;
  messageTs: string;
  resourceType: string;
  targetId: string;
  // The posted message, encrypted with the channel's key, so a later edit can restate it.
  encryptedMessage: Buffer;
  // A copy of the channel's config and project, kept when the alert is deleted so the message can still be edited.
  detachedEncryptedConfig: Buffer | null;
  detachedProjectId: string | null;
  createdAt: Date;
};

// A Slack app message an alert posted about a target, kept so a later event (a request closing) can edit it in place.
// Stored in alert_slack_messages and pruned after ALERT_HISTORY_RETENTION_DAYS.
export class AlertSlackMessage {
  private constructor(private readonly record: TAlertSlackMessageRecord) {}

  static create(
    input: Omit<TAlertSlackMessageRecord, "id" | "detachedEncryptedConfig" | "detachedProjectId" | "createdAt">,
    now: Date = new Date()
  ): AlertSlackMessage {
    return new AlertSlackMessage({
      ...input,
      id: randomUUID(),
      detachedEncryptedConfig: null,
      detachedProjectId: null,
      createdAt: now
    });
  }

  static restore(record: TAlertSlackMessageRecord): AlertSlackMessage {
    return new AlertSlackMessage({ ...record });
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get alertId(): string | null {
    return this.record.alertId;
  }

  get alertChannelId(): string | null {
    return this.record.alertChannelId;
  }

  get workflowIntegrationId(): string {
    return this.record.workflowIntegrationId;
  }

  get slackChannelId(): string {
    return this.record.slackChannelId;
  }

  get messageTs(): string {
    return this.record.messageTs;
  }

  get resourceType(): string {
    return this.record.resourceType;
  }

  get targetId(): string {
    return this.record.targetId;
  }

  get encryptedMessage(): Buffer {
    return this.record.encryptedMessage;
  }

  get detachedEncryptedConfig(): Buffer | null {
    return this.record.detachedEncryptedConfig;
  }

  get detachedProjectId(): string | null {
    return this.record.detachedProjectId;
  }

  get createdAt(): Date {
    return this.record.createdAt;
  }

  isDetached(): boolean {
    return this.record.alertId === null;
  }

  toJSON(): TAlertSlackMessageRecord {
    return { ...this.record };
  }
}
