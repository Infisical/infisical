import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

export type TApprovalRequestSlackMessageDALFactory = ReturnType<typeof approvalRequestSlackMessageDALFactory>;

export const approvalRequestSlackMessageDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalRequestSlackMessage);

  const findByRequestIds = async (orgId: string, approvalRequestIds: string[]) => {
    try {
      // The primary, since a close can be handled moments after a DM is stored.
      return await db(TableName.ApprovalRequestSlackMessage)
        .where({ orgId })
        .whereIn("approvalRequestId", approvalRequestIds)
        .orderBy("createdAt", "asc");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindApprovalRequestSlackMessagesByRequestIds" });
    }
  };

  const findRequestStatus = async (approvalRequestId: string) => {
    try {
      const request = await db(TableName.ApprovalRequests).where({ id: approvalRequestId }).first("status");
      return request?.status ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindApprovalRequestStatusForSlackMessage" });
    }
  };

  return { ...orm, findByRequestIds, findRequestStatus };
};
