import { TableName, TApprovalRequestSlackMessages, TApprovalRequestSlackMessagesInsert } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { ApprovalSlackMessage } from "../models/approval-slack-message";
import { TApprovalSlackMessageStore } from "../services/dependencies";

const T = TableName.ApprovalRequestSlackMessage;

const toModel = (row: TApprovalRequestSlackMessages) =>
  ApprovalSlackMessage.restore({
    id: row.id,
    orgId: row.orgId,
    approvalRequestId: row.approvalRequestId,
    userId: row.userId,
    workflowIntegrationId: row.workflowIntegrationId,
    slackUserId: row.slackUserId,
    slackChannelId: row.slackChannelId,
    messageTs: row.messageTs,
    encryptedMessage: row.encryptedMessage,
    createdAt: row.createdAt
  });

export class ApprovalSlackMessageStore implements TApprovalSlackMessageStore {
  constructor(private readonly connection: TStoreConnection) {}

  async create(message: ApprovalSlackMessage): Promise<void> {
    const record = message.toJSON();
    const row: TApprovalRequestSlackMessagesInsert & { id: string } = {
      id: record.id,
      orgId: record.orgId,
      approvalRequestId: record.approvalRequestId,
      userId: record.userId,
      workflowIntegrationId: record.workflowIntegrationId,
      slackUserId: record.slackUserId,
      slackChannelId: record.slackChannelId,
      messageTs: record.messageTs,
      encryptedMessage: record.encryptedMessage
    };
    try {
      await this.connection.writer()(T).insert(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Create approval request slack message" });
    }
  }

  async findById(id: string, options?: TReadOptions): Promise<ApprovalSlackMessage | null> {
    try {
      const row = (await this.connection.reader(options)(T).where({ id }).first()) as
        | TApprovalRequestSlackMessages
        | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval request slack message" });
    }
  }

  async listByRequestIds(
    { orgId, approvalRequestIds }: { orgId: string; approvalRequestIds: string[] },
    options?: TReadOptions
  ): Promise<ApprovalSlackMessage[]> {
    if (approvalRequestIds.length === 0) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(T)
        .where({ orgId })
        .where(inList(knex, `${T}.approvalRequestId`, approvalRequestIds, "uuid"))
        .orderBy("createdAt", "asc")) as TApprovalRequestSlackMessages[];
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval request slack messages by request ids" });
    }
  }

  async deleteById(id: string): Promise<void> {
    try {
      await this.connection.writer()(T).where({ id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete approval request slack message" });
    }
  }
}
