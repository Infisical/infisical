import { Knex } from "knex";
import { z } from "zod";

import { TDbClient } from "@app/db";
import { TableName, TUsers } from "@app/db/schemas";
import { DelegatedApprovalPolicyType } from "@app/domains/platform/approvals/ce/module";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols, sqlNestRelationships, withTransaction } from "@app/lib/knex";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";
import { SecretAccessPolicyConstraintsSchema } from "@app/services/approval-policy/secret-access/secret-access-policy-schemas";

import { ApproverType, BypasserType } from "./access-approval-policy-types";

const StoredConstraintsSchema = z.object({ version: z.literal(1), constraints: SecretAccessPolicyConstraintsSchema });

const parseConstraints = (constraints: unknown) => {
  const parsed = StoredConstraintsSchema.safeParse(constraints);
  if (parsed.success) return parsed.data.constraints;
  return { allowedSelfApprovals: true, requestExpirationTime: null, maxTimePeriod: null, requireJustification: false };
};

export type TSecretAccessApprovalPolicyDALFactory = ReturnType<typeof secretAccessApprovalPolicyDALFactory>;

export const secretAccessApprovalPolicyDALFactory = (db: TDbClient) => {
  const findSecretAccessPolicies = async (
    {
      policyId,
      projectId,
      envId,
      organizationId
    }: { policyId?: string; projectId?: string; envId?: string; organizationId?: string },
    tx?: Knex
  ) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.ApprovalPolicies)
        .where(`${TableName.ApprovalPolicies}.type`, ApprovalPolicyType.SecretAccess)
        .where((qb) => {
          if (policyId) void qb.where(`${TableName.ApprovalPolicies}.id`, policyId);
          if (projectId) void qb.where(`${TableName.ApprovalPolicies}.projectId`, projectId);
          if (organizationId) void qb.where(`${TableName.ApprovalPolicies}.organizationId`, organizationId);
        })
        .join(
          TableName.ApprovalPolicySecretEnvironment,
          `${TableName.ApprovalPolicies}.id`,
          `${TableName.ApprovalPolicySecretEnvironment}.policyId`
        )
        .join(
          TableName.Environment,
          `${TableName.ApprovalPolicySecretEnvironment}.envId`,
          `${TableName.Environment}.id`
        )
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .where((qb) => {
          if (envId) void qb.where(`${TableName.ApprovalPolicySecretEnvironment}.envId`, envId);
        })
        .leftJoin(
          TableName.ApprovalPolicySteps,
          `${TableName.ApprovalPolicies}.id`,
          `${TableName.ApprovalPolicySteps}.policyId`
        )
        .leftJoin(
          TableName.ApprovalPolicyStepApprovers,
          `${TableName.ApprovalPolicySteps}.id`,
          `${TableName.ApprovalPolicyStepApprovers}.policyStepId`
        )
        .leftJoin(TableName.Users, `${TableName.ApprovalPolicyStepApprovers}.userId`, `${TableName.Users}.id`)
        .leftJoin(
          TableName.ApprovalPolicyBypassers,
          `${TableName.ApprovalPolicies}.id`,
          `${TableName.ApprovalPolicyBypassers}.policyId`
        )
        .leftJoin<TUsers>(
          db(TableName.Users).as("bypasserUsers"),
          `${TableName.ApprovalPolicyBypassers}.userId`,
          "bypasserUsers.id"
        )
        .leftJoin(
          TableName.DelegatedApprovalPolicies,
          `${TableName.ApprovalPolicies}.id`,
          `${TableName.DelegatedApprovalPolicies}.policyId`
        )
        .select(selectAllTableCols(TableName.ApprovalPolicies))
        .select(
          db.ref("secretPath").withSchema(TableName.ApprovalPolicySecretEnvironment),
          db.ref("id").withSchema(TableName.Environment).as("environmentId"),
          db.ref("name").withSchema(TableName.Environment).as("envName"),
          db.ref("slug").withSchema(TableName.Environment).as("envSlug"),
          db.ref("id").withSchema(TableName.ApprovalPolicySteps).as("stepId"),
          db.ref("stepNumber").withSchema(TableName.ApprovalPolicySteps),
          db.ref("requiredApprovals").withSchema(TableName.ApprovalPolicySteps),
          db.ref("id").withSchema(TableName.ApprovalPolicyStepApprovers).as("approverRowId"),
          db.ref("userId").withSchema(TableName.ApprovalPolicyStepApprovers).as("approverUserId"),
          db.ref("groupId").withSchema(TableName.ApprovalPolicyStepApprovers).as("approverGroupId"),
          db.ref("username").withSchema(TableName.Users).as("approverUsername"),
          db.ref("userId").withSchema(TableName.ApprovalPolicyBypassers).as("bypasserUserId"),
          db.ref("groupId").withSchema(TableName.ApprovalPolicyBypassers).as("bypasserGroupId"),
          db.ref("username").withSchema("bypasserUsers").as("bypasserUsername"),
          db.ref("type").withSchema(TableName.DelegatedApprovalPolicies).as("delegatedApprovalType"),
          db.ref("connectionId").withSchema(TableName.DelegatedApprovalPolicies).as("delegatedApprovalConnectionId")
        )
        .orderBy(`${TableName.ApprovalPolicySteps}.stepNumber`, "asc");

      const formattedDocs = sqlNestRelationships({
        data: docs,
        key: "id",
        parentMapper: (data) => {
          const { allowedSelfApprovals, requestExpirationTime, maxTimePeriod, requireJustification } = parseConstraints(
            data.constraints
          );
          return {
            id: data.id,
            name: data.name,
            projectId: data.projectId,
            enforcementLevel: data.enforcementLevel,
            bypassForMachineIdentities: data.bypassForMachineIdentities ?? false,
            createdAt: data.createdAt,
            updatedAt: data.updatedAt,
            deletedAt: null as Date | null,
            secretPath: data.secretPath,
            envId: data.environmentId,
            maxTimePeriod,
            allowedSelfApprovals,
            requestExpirationTime,
            requireJustification,
            delegatedApproval: data.delegatedApprovalType
              ? {
                  type: data.delegatedApprovalType as DelegatedApprovalPolicyType,
                  connectionId: data.delegatedApprovalConnectionId as string
                }
              : null
          };
        },
        childrenMapper: [
          {
            key: "stepId",
            label: "steps" as const,
            mapper: ({ stepId: id, stepNumber, requiredApprovals }) => ({ id, stepNumber, requiredApprovals })
          },
          {
            key: "approverRowId",
            label: "approvers" as const,
            mapper: ({ approverUserId, approverGroupId, approverUsername, stepNumber, requiredApprovals }) =>
              approverUserId
                ? {
                    id: approverUserId,
                    type: ApproverType.User as const,
                    name: approverUsername,
                    sequence: stepNumber,
                    approvalsRequired: requiredApprovals
                  }
                : {
                    id: approverGroupId,
                    type: ApproverType.Group as const,
                    sequence: stepNumber,
                    approvalsRequired: requiredApprovals
                  }
          },
          {
            key: "bypasserUserId",
            label: "bypassers" as const,
            mapper: ({ bypasserUserId: id, bypasserUsername }) => ({
              id,
              type: BypasserType.User as const,
              name: bypasserUsername
            })
          },
          {
            key: "bypasserGroupId",
            label: "bypassers" as const,
            mapper: ({ bypasserGroupId: id }) => ({ id, type: BypasserType.Group as const })
          },
          {
            key: "environmentId",
            label: "environments" as const,
            mapper: ({ environmentId: id, envName, envSlug }) => ({ id, name: envName, slug: envSlug })
          }
        ]
      });

      return formattedDocs.map(({ steps, ...policy }) => {
        const [firstStep] = steps.sort((a, b) => a.stepNumber - b.stepNumber);
        return {
          ...policy,
          approvals: firstStep?.requiredApprovals ?? 1,
          approvers: policy.approvers.sort((a, b) => (a.sequence || 1) - (b.sequence || 1)),
          environment: policy.environments[0]
        };
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "Find secret access approval policies" });
    }
  };

  return withTransaction(db, { findSecretAccessPolicies });
};
