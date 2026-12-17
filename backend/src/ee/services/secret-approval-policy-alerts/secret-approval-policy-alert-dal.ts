import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";

export type TSecretApprovalPolicyAlertDALFactory = ReturnType<typeof secretApprovalPolicyAlertDALFactory>;

type TRequestScope = { orgId: string; projectId: string; policyId: string; requestIds: string[] };

// Reads the primary: a request commits with its event, and an empty read on the event path is terminal.
export const secretApprovalPolicyAlertDALFactory = (db: TDbClient) => {
  const findPoliciesByIds = async (policyIds: string[], policyType: ApprovalPolicyType) => {
    if (policyIds.length === 0) return [];
    try {
      return (await db(TableName.ApprovalPolicies)
        .whereIn("id", policyIds)
        .where({ type: policyType })
        .select("id", "name", "projectId", "organizationId")) as {
        id: string;
        name: string;
        projectId: string;
        organizationId: string;
      }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretApprovalAlertPolicies" });
    }
  };

  const $requests = ({ orgId, projectId, policyId, requestIds }: TRequestScope) =>
    db(TableName.ApprovalRequests)
      .whereIn(`${TableName.ApprovalRequests}.id`, requestIds)
      .where(`${TableName.ApprovalRequests}.organizationId`, orgId)
      .where(`${TableName.ApprovalRequests}.projectId`, projectId)
      .where(`${TableName.ApprovalRequests}.policyId`, policyId);

  const findAccessRequestsByIds = async (scope: TRequestScope) => {
    try {
      return (await $requests(scope)
        .leftJoin(
          TableName.ApprovalRequestGrants,
          `${TableName.ApprovalRequests}.id`,
          `${TableName.ApprovalRequestGrants}.requestId`
        )
        .select(
          db.ref("id").withSchema(TableName.ApprovalRequests),
          db.ref("requesterName").withSchema(TableName.ApprovalRequests),
          db.ref("requesterEmail").withSchema(TableName.ApprovalRequests),
          db.ref("requestData").withSchema(TableName.ApprovalRequests),
          db.ref("justification").withSchema(TableName.ApprovalRequests),
          db.ref("bypassReason").withSchema(TableName.ApprovalRequestGrants)
        )) as {
        id: string;
        requesterName: string;
        requesterEmail: string;
        requestData: unknown;
        justification: string | null;
        bypassReason: string | null;
      }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretAccessAlertRequests" });
    }
  };

  const findChangeRequestsByIds = async (scope: TRequestScope) => {
    try {
      return (await $requests(scope)
        .join(
          TableName.SecretChangeRequests,
          `${TableName.ApprovalRequests}.id`,
          `${TableName.SecretChangeRequests}.approvalRequestId`
        )
        .leftJoin(TableName.Users, `${TableName.SecretChangeRequests}.statusChangedByUserId`, `${TableName.Users}.id`)
        .select(
          db.ref("id").withSchema(TableName.ApprovalRequests),
          db.ref("requesterName").withSchema(TableName.ApprovalRequests),
          db.ref("requesterEmail").withSchema(TableName.ApprovalRequests),
          db.ref("folderId").withSchema(TableName.SecretChangeRequests),
          db.ref("commitMessage").withSchema(TableName.SecretChangeRequests),
          db.ref("bypassReason").withSchema(TableName.SecretChangeRequests),
          db.ref("firstName").withSchema(TableName.Users).as("mergedByFirstName"),
          db.ref("lastName").withSchema(TableName.Users).as("mergedByLastName"),
          db.ref("username").withSchema(TableName.Users).as("mergedByUsername"),
          db.ref("email").withSchema(TableName.Users).as("mergedByEmail")
        )) as {
        id: string;
        requesterName: string;
        requesterEmail: string;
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

  // Who may approve each step of these requests, as saved when the request was opened.
  const findStepApprovers = async (requestIds: string[]) => {
    if (requestIds.length === 0) return [];
    try {
      return (await db(TableName.ApprovalRequestSteps)
        .join(
          TableName.ApprovalRequestStepEligibleApprovers,
          `${TableName.ApprovalRequestSteps}.id`,
          `${TableName.ApprovalRequestStepEligibleApprovers}.stepId`
        )
        .whereIn(`${TableName.ApprovalRequestSteps}.requestId`, requestIds)
        .select(
          db.ref("requestId").withSchema(TableName.ApprovalRequestSteps),
          db.ref("stepNumber").withSchema(TableName.ApprovalRequestSteps),
          db.ref("userId").withSchema(TableName.ApprovalRequestStepEligibleApprovers),
          db.ref("groupId").withSchema(TableName.ApprovalRequestStepEligibleApprovers)
        )) as { requestId: string; stepNumber: number; userId: string | null; groupId: string | null }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretApprovalAlertStepApprovers" });
    }
  };

  return { findPoliciesByIds, findAccessRequestsByIds, findChangeRequestsByIds, findStepApprovers };
};
