import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TApprovalRequestApprovals, TApprovalRequestSteps } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify, selectAllTableCols } from "@app/lib/knex";

import {
  ApprovalPolicyType,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApproverType
} from "./approval-policy-enums";

type TLinkedRecordFilter = {
  policyId: string;
  connectionId: string;
  subject: string;
  stableId: string;
  recordId: string;
};

// Approval Request
export type TApprovalRequestDALFactory = ReturnType<typeof approvalRequestDALFactory>;
export const approvalRequestDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalRequests);

  const $attachStepRelations = async (steps: TApprovalRequestSteps[], dbInstance: Knex) => {
    if (!steps.length) {
      return [];
    }

    const stepIds = steps.map((step) => step.id);

    const [approvers, approvals] = await Promise.all([
      dbInstance(TableName.ApprovalRequestStepEligibleApprovers)
        .whereIn("stepId", stepIds)
        .select("stepId", "userId", "groupId"),
      dbInstance(TableName.ApprovalRequestApprovals).whereIn("stepId", stepIds)
    ]);

    const approversByStepId = approvers.reduce<Record<string, { type: ApproverType; id: string }[]>>(
      (acc, approver) => {
        const stepApprovers = acc[approver.stepId] || [];
        stepApprovers.push({
          type: approver.userId ? ApproverType.User : ApproverType.Group,
          id: (approver.userId || approver.groupId) as string
        });
        acc[approver.stepId] = stepApprovers;
        return acc;
      },
      {}
    );

    const approvalsByStepId = approvals.reduce<Record<string, TApprovalRequestApprovals[]>>((acc, approval) => {
      const stepApprovals = acc[approval.stepId] || [];
      stepApprovals.push(approval);
      acc[approval.stepId] = stepApprovals;
      return acc;
    }, {});

    return steps.map((step) => ({
      ...step,
      approvers: approversByStepId[step.id] || [],
      approvals: approvalsByStepId[step.id] || []
    }));
  };

  const findStepsByRequestIds = async (requestIds: string[], tx?: Knex) => {
    try {
      if (!requestIds.length) return {};
      const dbInstance = tx || db.replicaNode();
      const steps = await dbInstance(TableName.ApprovalRequestSteps)
        .whereIn("requestId", requestIds)
        .orderBy("stepNumber", "asc");
      const stepsWithRelations = await $attachStepRelations(steps, dbInstance);

      return stepsWithRelations.reduce<Record<string, typeof stepsWithRelations>>((acc, step) => {
        const requestSteps = acc[step.requestId] || [];
        requestSteps.push(step);
        acc[step.requestId] = requestSteps;
        return acc;
      }, {});
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval request steps by request ids" });
    }
  };

  const $whereEvidenceLinksRecord = (
    qb: Knex.QueryBuilder,
    { connectionId, subject, stableId, recordId }: Omit<TLinkedRecordFilter, "policyId">
  ) => {
    void qb
      .whereRaw(`"autoApprovalEvidence" -> 'inputs' @> ?::jsonb`, [
        JSON.stringify([{ connectionId, subject, stableId }])
      ])
      .orWhereRaw(`"autoApprovalEvidence" -> 'inputs' @> ?::jsonb`, [
        JSON.stringify([{ connectionId, subject, id: recordId }])
      ]);
  };

  // Whether an approved request on the policy already linked this record through an auto-approval request form field
  const hasApprovedRequestLinkingRecord = async ({ policyId, ...record }: TLinkedRecordFilter, tx?: Knex) => {
    try {
      const row = await (tx || db.replicaNode())(TableName.ApprovalRequests)
        .where({ policyId, status: ApprovalRequestStatus.Approved })
        .where((qb) => $whereEvidenceLinksRecord(qb, record))
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check approved request linking record" });
    }
  };

  const hasAutoApprovedRequestLinkingRecord = async ({ policyId, ...record }: TLinkedRecordFilter, tx?: Knex) => {
    try {
      const row = await (tx || db.replicaNode())(TableName.ApprovalRequests)
        .where({ policyId })
        .whereNotNull("autoApprovedAt")
        .where((qb) => $whereEvidenceLinksRecord(qb, record))
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check auto-approved request linking record" });
    }
  };

  const findStepsByRequestId = async (requestId: string, tx?: Knex) => {
    try {
      const dbInstance = tx || db.replicaNode();
      const steps = await dbInstance(TableName.ApprovalRequestSteps).where({ requestId }).orderBy("stepNumber", "asc");
      return await $attachStepRelations(steps, dbInstance);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval request steps" });
    }
  };

  const findByProjectId = async (
    policyType: ApprovalPolicyType,
    projectId: string,
    options?: { scopeType?: string | null; scopeId?: string | null; status?: ApprovalRequestStatus }
  ) => {
    try {
      const dbInstance = db.replicaNode();
      const baseQuery = dbInstance(TableName.ApprovalRequests)
        .where({ type: policyType, projectId })
        .orderBy("createdAt", "desc");

      if (options?.status) {
        void baseQuery.where({ status: options.status });
      }

      if (options?.scopeType === null) {
        void baseQuery.whereNull("scopeType");
      } else if (typeof options?.scopeType === "string") {
        void baseQuery.where({ scopeType: options.scopeType });
        if (typeof options?.scopeId === "string") {
          void baseQuery.where({ scopeId: options.scopeId });
        }
      }

      const requests = await baseQuery;

      if (!requests.length) {
        return [];
      }

      const stepsByRequestId = await findStepsByRequestIds(
        requests.map((req) => req.id),
        dbInstance
      );

      return requests.map((req) => ({
        ...req,
        steps: stepsByRequestId[req.id] || []
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval requests by project id" });
    }
  };

  const findByIdForUpdate = async (id: string, tx: Knex) => {
    try {
      const row = await tx(TableName.ApprovalRequests).forUpdate().where({ id }).first();
      return row || null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindApprovalRequestByIdForUpdate" });
    }
  };

  const findPendingByPolicyIdForUpdate = async (policyId: string, tx: Knex) => {
    try {
      return await tx(TableName.ApprovalRequests)
        .forUpdate()
        .where({ policyId, status: ApprovalRequestStatus.Pending })
        .orderBy("id", "asc");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPendingApprovalRequestsByPolicyIdForUpdate" });
    }
  };

  const findOpenSecretChangeRequestsWhereSubjectIsApprover = async (args: {
    projectId: string;
    userIds?: string[];
    groupId?: string;
  }) => {
    try {
      if (!args.userIds?.length && !args.groupId) return [];

      const dbInstance = db.replicaNode();
      const query = dbInstance(TableName.ApprovalRequestStepEligibleApprovers)
        .innerJoin(
          TableName.ApprovalRequestSteps,
          `${TableName.ApprovalRequestSteps}.id`,
          `${TableName.ApprovalRequestStepEligibleApprovers}.stepId`
        )
        .innerJoin(
          TableName.ApprovalRequests,
          `${TableName.ApprovalRequests}.id`,
          `${TableName.ApprovalRequestSteps}.requestId`
        )
        .innerJoin(
          TableName.SecretChangeRequests,
          `${TableName.SecretChangeRequests}.approvalRequestId`,
          `${TableName.ApprovalRequests}.id`
        )
        .where(`${TableName.ApprovalRequests}.projectId`, args.projectId)
        .where(`${TableName.ApprovalRequests}.type`, ApprovalPolicyType.SecretChange)
        .where(`${TableName.ApprovalRequests}.status`, ApprovalRequestStatus.Open);

      if (args.userIds?.length) {
        void query.whereIn(`${TableName.ApprovalRequestStepEligibleApprovers}.userId`, args.userIds);
      } else if (args.groupId) {
        void query.where(`${TableName.ApprovalRequestStepEligibleApprovers}.groupId`, args.groupId);
      }

      const rows = await query
        .distinct(`${TableName.SecretChangeRequests}.slug`)
        .orderBy(`${TableName.SecretChangeRequests}.slug`, "asc")
        .select<{ slug: string }[]>();

      return rows;
    } catch (error) {
      throw new DatabaseError({
        error,
        name: "Find open secret change requests where subject is approver"
      });
    }
  };

  const markExpiredRequests = async ({ limit }: { limit: number }, tx?: Knex) => {
    try {
      const dbInstance = tx || db;
      return await dbInstance(TableName.ApprovalRequests)
        .whereIn(
          "id",
          dbInstance(TableName.ApprovalRequests)
            .select("id")
            .where("status", ApprovalRequestStatus.Pending)
            .whereNotNull("expiresAt")
            .where("expiresAt", "<", new Date())
            .limit(limit)
        )
        .where("status", ApprovalRequestStatus.Pending)
        .update({ status: ApprovalRequestStatus.Expired })
        .returning("*");
    } catch (error) {
      throw new DatabaseError({ error, name: "Mark expired approval requests" });
    }
  };

  return {
    ...orm,
    findStepsByRequestId,
    findStepsByRequestIds,
    hasApprovedRequestLinkingRecord,
    hasAutoApprovedRequestLinkingRecord,
    findByProjectId,
    findByIdForUpdate,
    findPendingByPolicyIdForUpdate,
    findOpenSecretChangeRequestsWhereSubjectIsApprover,
    markExpiredRequests
  };
};

// Approval Request Steps
export type TApprovalRequestStepsDALFactory = ReturnType<typeof approvalRequestStepsDALFactory>;
export const approvalRequestStepsDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalRequestSteps);
  return orm;
};

// Approval Request Step Eligible Approvers
export type TApprovalRequestStepEligibleApproversDALFactory = ReturnType<
  typeof approvalRequestStepEligibleApproversDALFactory
>;
export const approvalRequestStepEligibleApproversDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalRequestStepEligibleApprovers);
  return orm;
};

// Approval Request Grants
export type TApprovalRequestGrantsDALFactory = ReturnType<typeof approvalRequestGrantsDALFactory>;
export const approvalRequestGrantsDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalRequestGrants);

  const findByIdForUpdate = async (id: string, tx: Knex) => {
    try {
      const grant = await tx(TableName.ApprovalRequestGrants).forUpdate().where({ id }).first();
      return grant || null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindApprovalRequestGrantByIdForUpdate" });
    }
  };

  const markExpiredGrants = async () => {
    try {
      const result = await db(TableName.ApprovalRequestGrants)
        .where("status", ApprovalRequestGrantStatus.Active)
        .whereNotNull("expiresAt")
        .where("expiresAt", "<", new Date())
        .update({ status: ApprovalRequestGrantStatus.Expired });

      return result;
    } catch (error) {
      throw new DatabaseError({ error, name: "Mark expired approval grants" });
    }
  };

  const findByProjectAndScope = async (filter: {
    projectId: string;
    type: string;
    scopeType: string | null;
    scopeId: string | null;
  }) => {
    try {
      const query = db
        .replicaNode()(TableName.ApprovalRequestGrants)
        .leftJoin(
          TableName.ApprovalRequests,
          `${TableName.ApprovalRequests}.id`,
          `${TableName.ApprovalRequestGrants}.requestId`
        )
        .where(`${TableName.ApprovalRequestGrants}.projectId`, filter.projectId)
        .where(`${TableName.ApprovalRequestGrants}.type`, filter.type)
        .select(selectAllTableCols(TableName.ApprovalRequestGrants));

      if (filter.scopeType === null) {
        void query.whereNull(`${TableName.ApprovalRequests}.scopeType`);
      } else {
        void query
          .where(`${TableName.ApprovalRequests}.scopeType`, filter.scopeType)
          .where(`${TableName.ApprovalRequests}.scopeId`, filter.scopeId as string);
      }

      const grants = await query;
      return grants as Awaited<ReturnType<typeof orm.find>>;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindGrantsByProjectAndScope" });
    }
  };

  return { ...orm, findByIdForUpdate, markExpiredGrants, findByProjectAndScope };
};

// Approval Request Approvals
export type TApprovalRequestApprovalsDALFactory = ReturnType<typeof approvalRequestApprovalsDALFactory>;
export const approvalRequestApprovalsDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalRequestApprovals);
  return orm;
};
