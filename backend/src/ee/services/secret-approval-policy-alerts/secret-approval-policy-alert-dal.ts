import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";

export type TSecretApprovalPolicyAlertDALFactory = ReturnType<typeof secretApprovalPolicyAlertDALFactory>;

// Reads the primary: a request commits with its event, and an empty read on the event path is terminal.
export const secretApprovalPolicyAlertDALFactory = (db: TDbClient) => {
  const findChangeRequestsByApprovalRequestIds = async (approvalRequestIds: string[]) => {
    if (approvalRequestIds.length === 0) return [];
    try {
      return (await db(TableName.SecretChangeRequests)
        .whereIn(`${TableName.SecretChangeRequests}.approvalRequestId`, approvalRequestIds)
        .leftJoin(TableName.Users, `${TableName.SecretChangeRequests}.statusChangedByUserId`, `${TableName.Users}.id`)
        .select(
          db.ref("approvalRequestId").withSchema(TableName.SecretChangeRequests),
          db.ref("folderId").withSchema(TableName.SecretChangeRequests),
          db.ref("commitMessage").withSchema(TableName.SecretChangeRequests),
          db.ref("bypassReason").withSchema(TableName.SecretChangeRequests),
          db.ref("firstName").withSchema(TableName.Users).as("mergedByFirstName"),
          db.ref("lastName").withSchema(TableName.Users).as("mergedByLastName"),
          db.ref("username").withSchema(TableName.Users).as("mergedByUsername"),
          db.ref("email").withSchema(TableName.Users).as("mergedByEmail")
        )) as {
        approvalRequestId: string;
        folderId: string;
        commitMessage: string | null;
        bypassReason: string | null;
        mergedByFirstName: string | null;
        mergedByLastName: string | null;
        mergedByUsername: string | null;
        mergedByEmail: string | null;
      }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretChangeAlertRequests" });
    }
  };

  return { findChangeRequestsByApprovalRequestIds };
};
