import { TableName } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { AlertSlackMessage } from "../models/alert-slack-message";
import { TAlertSlackMessageStore, TAlertSlackMessageWithSource } from "../services/dependencies";

type TJoinedRow = {
  id: string;
  orgId: string;
  alertId: string | null;
  alertChannelId: string | null;
  workflowIntegrationId: string;
  slackChannelId: string;
  messageTs: string;
  resourceType: string;
  targetId: string;
  encryptedMessage: Buffer;
  detachedEncryptedConfig: Buffer | null;
  detachedProjectId: string | null;
  createdAt: Date;
  alertEnabled: boolean | null;
  channelEnabled: boolean | null;
  channelEncryptedConfig: Buffer | null;
  channelProjectId: string | null;
  membershipId: string | null;
};

const toResult = (row: TJoinedRow): TAlertSlackMessageWithSource => {
  const message = AlertSlackMessage.restore({
    id: row.id,
    orgId: row.orgId,
    alertId: row.alertId,
    alertChannelId: row.alertChannelId,
    workflowIntegrationId: row.workflowIntegrationId,
    slackChannelId: row.slackChannelId,
    messageTs: row.messageTs,
    resourceType: row.resourceType,
    targetId: row.targetId,
    encryptedMessage: row.encryptedMessage,
    detachedEncryptedConfig: row.detachedEncryptedConfig,
    detachedProjectId: row.detachedProjectId,
    createdAt: row.createdAt
  });
  if (row.alertEnabled === null || row.channelEnabled === null || row.channelEncryptedConfig === null) {
    return { message, source: null };
  }
  return {
    message,
    source: {
      alertEnabled: row.alertEnabled,
      channelEnabled: row.channelEnabled,
      channelEncryptedConfig: row.channelEncryptedConfig,
      channelProjectId: row.channelProjectId,
      isMember: row.membershipId !== null
    }
  };
};

export class AlertSlackMessageStore implements TAlertSlackMessageStore {
  constructor(private readonly connection: TStoreConnection) {}

  async create(message: AlertSlackMessage): Promise<void> {
    const record = message.toJSON();
    try {
      await this.connection
        .writer()(TableName.AlertSlackMessage)
        .insert({
          id: record.id,
          orgId: record.orgId,
          alertId: record.alertId,
          alertChannelId: record.alertChannelId,
          workflowIntegrationId: record.workflowIntegrationId,
          slackChannelId: record.slackChannelId,
          messageTs: record.messageTs,
          resourceType: record.resourceType,
          targetId: record.targetId,
          encryptedMessage: record.encryptedMessage,
          detachedEncryptedConfig: record.detachedEncryptedConfig,
          detachedProjectId: record.detachedProjectId
        } as never);
    } catch (error) {
      throw new DatabaseError({ error, name: "Create alert slack message" });
    }
  }

  async listByTargets(
    input: { orgId: string; resourceType: string; targetIds: string[] },
    options?: TReadOptions
  ): Promise<TAlertSlackMessageWithSource[]> {
    if (input.targetIds.length === 0) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.AlertSlackMessage)
        .leftJoin(TableName.Alert, `${TableName.Alert}.id`, `${TableName.AlertSlackMessage}.alertId`)
        .leftJoin(
          TableName.AlertChannel,
          `${TableName.AlertChannel}.id`,
          `${TableName.AlertSlackMessage}.alertChannelId`
        )
        .leftJoin(TableName.AlertChannelMembership, (join) => {
          join
            .on(`${TableName.AlertChannelMembership}.alertId`, `${TableName.AlertSlackMessage}.alertId`)
            .andOn(`${TableName.AlertChannelMembership}.channelId`, `${TableName.AlertSlackMessage}.alertChannelId`);
        })
        .where(`${TableName.AlertSlackMessage}.orgId`, input.orgId)
        .where(`${TableName.AlertSlackMessage}.resourceType`, input.resourceType)
        .where(inList(knex, `${TableName.AlertSlackMessage}.targetId`, input.targetIds, "text"))
        .select(
          `${TableName.AlertSlackMessage}.*`,
          knex.ref("enabled").withSchema(TableName.Alert).as("alertEnabled"),
          knex.ref("enabled").withSchema(TableName.AlertChannel).as("channelEnabled"),
          knex.ref("encryptedConfig").withSchema(TableName.AlertChannel).as("channelEncryptedConfig"),
          knex.ref("projectId").withSchema(TableName.AlertChannel).as("channelProjectId"),
          knex.ref("id").withSchema(TableName.AlertChannelMembership).as("membershipId")
        )
        .orderBy(`${TableName.AlertSlackMessage}.createdAt`, "asc")
        .orderBy(`${TableName.AlertSlackMessage}.id`, "asc")) as TJoinedRow[];
      return rows.map(toResult);
    } catch (error) {
      throw new DatabaseError({ error, name: "List alert slack messages by targets" });
    }
  }

  async deleteById(id: string): Promise<void> {
    try {
      await this.connection.writer()(TableName.AlertSlackMessage).where({ id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete alert slack message" });
    }
  }

  async detachFromAlerts(alertIds: string[]): Promise<void> {
    if (alertIds.length === 0) return;
    const knex = this.connection.writer();
    try {
      await knex.raw(
        `DELETE FROM ?? m WHERE m."alertId" = ANY(?) AND NOT EXISTS (
          SELECT 1 FROM ?? a
          JOIN ?? c ON c.id = m."alertChannelId"
          JOIN ?? cm ON cm."alertId" = a.id AND cm."channelId" = c.id
          WHERE a.id = m."alertId" AND a.enabled AND c.enabled
        )`,
        [
          TableName.AlertSlackMessage,
          alertIds,
          TableName.Alert,
          TableName.AlertChannel,
          TableName.AlertChannelMembership
        ]
      );
      await knex.raw(
        `UPDATE ?? m SET "alertId" = NULL, "alertChannelId" = NULL,
          "detachedEncryptedConfig" = c."encryptedConfig", "detachedProjectId" = c."projectId"
        FROM ?? c WHERE c.id = m."alertChannelId" AND m."alertId" = ANY(?)`,
        [TableName.AlertSlackMessage, TableName.AlertChannel, alertIds]
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "Detach alert slack messages from alerts" });
    }
  }

  async deleteCreatedBefore(before: Date): Promise<number> {
    try {
      return await this.connection.writer()(TableName.AlertSlackMessage).where("createdAt", "<", before).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete alert slack messages created before" });
    }
  }
}
