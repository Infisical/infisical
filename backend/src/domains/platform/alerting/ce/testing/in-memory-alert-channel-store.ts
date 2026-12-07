import { EntityNotFoundError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";

import { AlertChannel } from "../models/alert-channel";
import { AlertPrincipalType } from "../models/enums";
import { TAlertChannelStore, TRecipientInScope } from "../services/dependencies";
import {
  compareRecipients,
  InMemoryAlertingState,
  oldestFirst,
  TStoredChannel,
  TStoredRecipient
} from "./in-memory-alerting-state";

export class InMemoryAlertChannelStore implements TAlertChannelStore {
  constructor(private readonly state: InMemoryAlertingState) {}

  async findById(id: string) {
    const channel = this.state.channels.get(id);
    return channel ? this.toModel(channel) : null;
  }

  async listByAlertId(alertId: string) {
    return this.listAttachedTo([alertId]);
  }

  async listByAlertIds(alertIds: string[]) {
    return this.listAttachedTo(alertIds);
  }

  async listByAlertIdForUpdate(alertId: string) {
    return this.listAttachedTo([alertId]);
  }

  async listAlertsByWorkflowIntegration(workflowIntegrationId: string) {
    const alertIds = new Set<string>();
    this.state.channels.forEach((channel) => {
      if (channel.workflowIntegrationId !== workflowIntegrationId) return;
      this.state.alertIdsOf(channel.id).forEach((alertId) => alertIds.add(alertId));
    });
    return [...alertIds].sort().map((alertId) => ({
      alertId,
      projectId: this.state.alerts.get(alertId)?.projectId ?? null
    }));
  }

  async create(channel: AlertChannel, alertId: string) {
    const { recipients, ...record } = channel.toJSON();
    if (this.state.channels.has(record.id)) {
      throw new DatabaseError({ error: new Error("duplicate alert channel id"), name: "Create alert channel" });
    }
    const now = this.state.now();
    this.state.channels.set(record.id, { ...record, createdAt: now, updatedAt: now });
    this.state.insertRecipients(record.id, recipients, "Create alert channel");
    this.state.insertMembership(alertId, record.id, "Create alert channel");
    return AlertChannel.restore({ ...this.state.readChannel(record.id)!, recipients });
  }

  async save(channel: AlertChannel) {
    const { recipients, ...record } = channel.toJSON();
    const existing = this.state.channels.get(record.id);
    if (!existing) throw new EntityNotFoundError({ message: `Alert channel with ID '${record.id}' not found` });
    this.state.channels.set(record.id, {
      ...existing,
      name: record.name,
      encryptedConfig: Buffer.from(record.encryptedConfig),
      workflowIntegrationId: record.workflowIntegrationId,
      enabled: record.enabled,
      updatedAt: this.state.now()
    });
    if (channel.hasReplacedRecipients) {
      this.state.deleteRecipientsWhere((recipient) => recipient.channelId === record.id);
      this.state.insertRecipients(record.id, recipients, "Save alert channel");
    }
    return this.toModel(this.state.readChannel(record.id)!);
  }

  async deleteByIds(ids: string[]) {
    this.state.deleteChannels(ids);
  }

  async listRecipientsByPrincipals(principals: { principalType: AlertPrincipalType; principalIds: string[] }[]) {
    return this.inScope(
      this.state.recipients.filter((recipient) =>
        principals.some(
          (group) =>
            group.principalType === recipient.principalType && group.principalIds.includes(recipient.principalId)
        )
      )
    );
  }

  async deleteRecipients(rows: Pick<TRecipientInScope, "channelId" | "principalType" | "principalId">[]) {
    const deleted = this.state.deleteRecipientsWhere((recipient) =>
      rows.some(
        (row) =>
          row.channelId === recipient.channelId &&
          row.principalType === recipient.principalType &&
          row.principalId === recipient.principalId
      )
    );
    this.state.disableChannelsWithoutRecipients(deleted.map((recipient) => recipient.channelId));
  }

  async deleteRecipientsByPrincipals(input: { principalType: AlertPrincipalType; principalIds: string[] }) {
    const deleted = this.state.deleteRecipientsWhere(
      (recipient) =>
        recipient.principalType === input.principalType && input.principalIds.includes(recipient.principalId)
    );
    this.state.disableChannelsWithoutRecipients(deleted.map((recipient) => recipient.channelId));
  }

  async listUserRecipients(input: { after?: { channelId: string; userId: string }; limit: number }) {
    const { after } = input;
    return this.inScope(
      this.state.recipients.filter(
        (recipient) =>
          recipient.principalType === AlertPrincipalType.User &&
          (!after ||
            recipient.channelId > after.channelId ||
            (recipient.channelId === after.channelId && recipient.principalId > after.userId))
      )
    ).slice(0, input.limit);
  }

  private listAttachedTo(alertIds: string[]) {
    const channelIds = new Set(alertIds.flatMap((alertId) => this.state.channelIdsOf(alertId)));
    return oldestFirst([...this.state.channels.values()].filter((channel) => channelIds.has(channel.id))).map(
      (channel) => this.toModel(channel)
    );
  }

  private inScope(recipients: TStoredRecipient[]): TRecipientInScope[] {
    return [...recipients].sort(compareRecipients).map((recipient) => {
      const channel = this.state.channels.get(recipient.channelId)!;
      return {
        channelId: recipient.channelId,
        orgId: channel.orgId,
        projectId: channel.projectId,
        principalType: recipient.principalType,
        principalId: recipient.principalId
      };
    });
  }

  private toModel(channel: TStoredChannel) {
    return AlertChannel.restore({
      ...this.state.readChannel(channel.id)!,
      recipients: this.state.recipientsOf(channel.id)
    });
  }
}
