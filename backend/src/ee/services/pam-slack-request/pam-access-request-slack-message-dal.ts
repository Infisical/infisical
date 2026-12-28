import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

export type TPamAccessRequestSlackMessageDALFactory = ReturnType<typeof pamAccessRequestSlackMessageDALFactory>;

export const pamAccessRequestSlackMessageDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.PamAccessRequestSlackMessage);

  const findByRequestIds = async (orgId: string, approvalRequestIds: string[]) => {
    try {
      // The primary, since a decision can be handled moments after the card is stored.
      return await db(TableName.PamAccessRequestSlackMessage)
        .where({ orgId })
        .whereIn("approvalRequestId", approvalRequestIds);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPamAccessRequestSlackMessagesByRequestIds" });
    }
  };

  // Claims the right to send the thread reply for this status, so a retried event never sends it twice.
  const claimNotifiedStatus = async (id: string, status: string) => {
    try {
      const updated = await db(TableName.PamAccessRequestSlackMessage)
        .where({ id })
        .where((query) => {
          void query.whereNull("notifiedStatus").orWhereNot("notifiedStatus", status);
        })
        .update({ notifiedStatus: status })
        .returning("id");
      return updated.length > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "ClaimPamAccessRequestSlackMessageNotifiedStatus" });
    }
  };

  // Gives the claim back after the reply failed, so a retried event sends it.
  const releaseNotifiedStatus = async (id: string, status: string) => {
    try {
      await db(TableName.PamAccessRequestSlackMessage)
        .where({ id, notifiedStatus: status })
        .update({ notifiedStatus: null });
    } catch (error) {
      throw new DatabaseError({ error, name: "ReleasePamAccessRequestSlackMessageNotifiedStatus" });
    }
  };

  return { ...orm, findByRequestIds, claimNotifiedStatus, releaseNotifiedStatus };
};
