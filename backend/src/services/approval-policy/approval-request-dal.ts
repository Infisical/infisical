import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

// Only for certificateService replacing a stuck pending request: it closes that request without the closure event the
// Approvals domain's closePendingRequest emits, so it can't move until that close is allowed to emit one.
export type TApprovalRequestDALFactory = ReturnType<typeof approvalRequestDALFactory>;
export const approvalRequestDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalRequests);

  const findByIdForUpdate = async (id: string, tx: Knex) => {
    try {
      const row = await tx(TableName.ApprovalRequests).forUpdate().where({ id }).first();
      return row || null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindApprovalRequestByIdForUpdate" });
    }
  };

  return { update: orm.update, findByIdForUpdate };
};
