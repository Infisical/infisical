import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

export type TApprovalRequestSlackMessageDALFactory = ReturnType<typeof approvalRequestSlackMessageDALFactory>;

export const approvalRequestSlackMessageDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalRequestSlackMessage);

  const findByRequestIds = async (orgId: string, approvalRequestIds: string[]) => {
    try {
      return await db
        .replicaNode()(TableName.ApprovalRequestSlackMessage)
        .where({ orgId })
        .whereIn("approvalRequestId", approvalRequestIds)
        .orderBy("createdAt", "asc");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindApprovalRequestSlackMessagesByRequestIds" });
    }
  };

  return { ...orm, findByRequestIds };
};
