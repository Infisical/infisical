import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { ApprovalPoliciesSchema, TableName, TApprovalPolicies } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { canonicalizeSecretPathPattern } from "@app/lib/fn";
import { ormify, selectAllTableCols, sqlNestRelationships } from "@app/lib/knex";
import { certManagerProjectIdsInOrgTree } from "@app/services/cert-manager-instance/cert-manager-resource-limit-fns";

import {
  CERTIFICATE_POLICY_TYPES,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApproverType,
  PKI_APPROVAL_POLICY_TYPES
} from "./approval-policy-enums";
import { ApprovalPolicyStep, PolicyBypasser } from "./approval-policy-types";

// Approval Policy
export type TApprovalPolicyDALFactory = ReturnType<typeof approvalPolicyDALFactory>;
export const approvalPolicyDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalPolicies);

  const findByIdForUpdate = async (id: string, tx: Knex) => {
    try {
      return await tx(TableName.ApprovalPolicies).where({ id }).forUpdate().first();
    } catch (error) {
      throw new DatabaseError({ error, name: "FindApprovalPolicyByIdForUpdate" });
    }
  };

  const findByIdForShare = async (id: string, tx: Knex) => {
    try {
      return await tx(TableName.ApprovalPolicies).where({ id }).forShare().first();
    } catch (error) {
      throw new DatabaseError({ error, name: "FindApprovalPolicyByIdForShare" });
    }
  };

  // Locked in one order, so two profiles renamed at once can't deadlock on the policies they share.
  const findCertificatePoliciesForUpdate = async (projectId: string, tx: Knex) => {
    try {
      return await tx(TableName.ApprovalPolicies)
        .where({ projectId })
        .whereIn("type", CERTIFICATE_POLICY_TYPES)
        .orderBy("id", "asc")
        .forUpdate();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate approval policies for update" });
    }
  };

  const findStepsByPolicyId = async (policyId: string, tx?: Knex) => {
    try {
      const dbInstance = tx || db.replicaNode();
      const steps = await dbInstance(TableName.ApprovalPolicySteps).where({ policyId }).orderBy("stepNumber", "asc");

      if (!steps.length) {
        return [];
      }

      const stepIds = steps.map((step) => step.id);

      const approvers = await dbInstance(TableName.ApprovalPolicyStepApprovers)
        .whereIn("policyStepId", stepIds)
        .select("policyStepId", "userId", "groupId");

      const approversByStepId = approvers.reduce<Record<string, { type: ApproverType; id: string }[]>>(
        (acc, approver) => {
          const stepApprovers = acc[approver.policyStepId] || [];
          stepApprovers.push({
            type: approver.userId ? ApproverType.User : ApproverType.Group,
            id: (approver.userId || approver.groupId) as string
          });
          acc[approver.policyStepId] = stepApprovers;
          return acc;
        },
        {}
      );

      return steps.map((step) => {
        const stepApprovers = approversByStepId[step.id] || [];

        const formattedStep: ApprovalPolicyStep = {
          requiredApprovals: step.requiredApprovals,
          approvers: stepApprovers
        };

        if (step.name) {
          formattedStep.name = step.name;
        }
        if (typeof step.notifyApprovers === "boolean") {
          formattedStep.notifyApprovers = step.notifyApprovers;
        }

        return formattedStep;
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy steps" });
    }
  };

  const findBypassersByPolicyId = async (policyId: string, tx?: Knex): Promise<PolicyBypasser[]> => {
    try {
      const dbInstance = tx || db.replicaNode();
      const rows = (await dbInstance(TableName.ApprovalPolicyBypassers)
        .where({ policyId })
        .select("userId", "groupId")) as { userId: string | null; groupId: string | null }[];

      return rows.map((row) => ({
        type: row.userId ? ApproverType.User : ApproverType.Group,
        id: (row.userId || row.groupId) as string
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy bypassers" });
    }
  };

  const findBypassersByPolicyIds = async (policyIds: string[]): Promise<Record<string, PolicyBypasser[]>> => {
    if (!policyIds.length) return {};
    try {
      const dbInstance = db.replicaNode();
      const rows = (await dbInstance(TableName.ApprovalPolicyBypassers)
        .whereIn("policyId", policyIds)
        .select("policyId", "userId", "groupId")) as {
        policyId: string;
        userId: string | null;
        groupId: string | null;
      }[];

      return rows.reduce<Record<string, PolicyBypasser[]>>((acc, row) => {
        const list = acc[row.policyId] || [];
        list.push({
          type: row.userId ? ApproverType.User : ApproverType.Group,
          id: (row.userId || row.groupId) as string
        });
        acc[row.policyId] = list;
        return acc;
      }, {});
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy bypassers by policy ids" });
    }
  };

  const findByProjectId = async (
    policyType: ApprovalPolicyType,
    projectId: string,
    options?: { scopeType?: string | null; scopeId?: string | null },
    tx?: Knex
  ) => {
    try {
      const dbInstance = tx || db.replicaNode();
      const baseQuery = dbInstance(TableName.ApprovalPolicies)
        .where({ type: policyType, projectId })
        .orderBy("id", "asc");

      if (options?.scopeType === null) {
        void baseQuery.whereNull("scopeType");
      } else if (typeof options?.scopeType === "string") {
        void baseQuery.where({ scopeType: options.scopeType });
        if (typeof options?.scopeId === "string") {
          void baseQuery.where({ scopeId: options.scopeId });
        }
      }

      const policies = await baseQuery;

      if (!policies.length) {
        return [];
      }

      const policyIds = policies.map((p) => p.id);

      const steps = await dbInstance(TableName.ApprovalPolicySteps)
        .whereIn("policyId", policyIds)
        .orderBy("stepNumber", "asc");

      const bypassers = (await dbInstance(TableName.ApprovalPolicyBypassers)
        .whereIn("policyId", policyIds)
        .select("policyId", "userId", "groupId")) as {
        policyId: string;
        userId: string | null;
        groupId: string | null;
      }[];

      const bypassersByPolicyId = bypassers.reduce<Record<string, PolicyBypasser[]>>((acc, row) => {
        const list = acc[row.policyId] || [];
        list.push({
          type: row.userId ? ApproverType.User : ApproverType.Group,
          id: (row.userId || row.groupId) as string
        });
        acc[row.policyId] = list;
        return acc;
      }, {});

      const stepsByPolicyId: Record<string, ApprovalPolicyStep[]> = {};

      if (steps.length) {
        const stepIds = steps.map((step) => step.id);

        const approvers = await dbInstance(TableName.ApprovalPolicyStepApprovers)
          .whereIn("policyStepId", stepIds)
          .select("policyStepId", "userId", "groupId");

        const approversByStepId = approvers.reduce<Record<string, { type: ApproverType; id: string }[]>>(
          (acc, approver) => {
            const stepApprovers = acc[approver.policyStepId] || [];
            stepApprovers.push({
              type: approver.userId ? ApproverType.User : ApproverType.Group,
              id: (approver.userId || approver.groupId) as string
            });
            acc[approver.policyStepId] = stepApprovers;
            return acc;
          },
          {}
        );

        steps.forEach((step) => {
          const stepApprovers = approversByStepId[step.id] || [];
          const formattedStep: ApprovalPolicyStep = {
            requiredApprovals: step.requiredApprovals,
            approvers: stepApprovers
          };

          if (step.name) {
            formattedStep.name = step.name;
          }
          if (typeof step.notifyApprovers === "boolean") {
            formattedStep.notifyApprovers = step.notifyApprovers;
          }

          if (!stepsByPolicyId[step.policyId]) {
            stepsByPolicyId[step.policyId] = [];
          }
          stepsByPolicyId[step.policyId].push(formattedStep);
        });
      }

      return policies.map((policy) => ({
        ...policy,
        steps: stepsByPolicyId[policy.id] || [],
        bypassers: bypassersByPolicyId[policy.id] || []
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policies by project id" });
    }
  };

  const findSecretAccessPoliciesByEnvId = async ({ projectId, envId }: { projectId: string; envId: string }) => {
    try {
      return (await db
        .replicaNode()(TableName.ApprovalPolicies)
        .join(
          TableName.ApprovalPolicySecretEnvironment,
          `${TableName.ApprovalPolicySecretEnvironment}.policyId`,
          `${TableName.ApprovalPolicies}.id`
        )
        .where(`${TableName.ApprovalPolicies}.type`, ApprovalPolicyType.SecretAccess)
        .where(`${TableName.ApprovalPolicies}.projectId`, projectId)
        .where(`${TableName.ApprovalPolicySecretEnvironment}.envId`, envId)
        .select(selectAllTableCols(TableName.ApprovalPolicies))
        .select(db.ref("secretPath").withSchema(TableName.ApprovalPolicySecretEnvironment))) as (TApprovalPolicies & {
        secretPath: string;
      })[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find secret access approval policies by environment" });
    }
  };

  /**
   * Return the list of policies (with name + id) in a project or an organization that include any of the
   * given subjects as an approver on any step. The subjects are identified by `userIds` OR `groupId` (not
   * both). Used to block removing members while they're still wired up as reviewers.
   */
  const findPoliciesWhereSubjectIsApprover = async (
    args: {
      type?: ApprovalPolicyType;
      scopeType?: string;
      scopeId?: string;
      userIds?: string[];
      groupId?: string;
    } & ({ projectId: string; organizationId?: undefined } | { projectId?: undefined; organizationId: string })
  ) => {
    try {
      const dbInstance = db.replicaNode();

      const baseQuery = dbInstance(TableName.ApprovalPolicies)
        .innerJoin(
          TableName.ApprovalPolicySteps,
          `${TableName.ApprovalPolicySteps}.policyId`,
          `${TableName.ApprovalPolicies}.id`
        )
        .innerJoin(
          TableName.ApprovalPolicyStepApprovers,
          `${TableName.ApprovalPolicyStepApprovers}.policyStepId`,
          `${TableName.ApprovalPolicySteps}.id`
        );

      if (args.projectId) {
        void baseQuery.where(`${TableName.ApprovalPolicies}.projectId`, args.projectId);
      } else if (args.organizationId) {
        void baseQuery.where(`${TableName.ApprovalPolicies}.organizationId`, args.organizationId);
      } else {
        return [];
      }

      if (args.type) {
        void baseQuery.where(`${TableName.ApprovalPolicies}.type`, args.type);
      }

      if (typeof args.scopeType === "string") {
        void baseQuery.where(`${TableName.ApprovalPolicies}.scopeType`, args.scopeType);
        if (typeof args.scopeId === "string") {
          void baseQuery.where(`${TableName.ApprovalPolicies}.scopeId`, args.scopeId);
        }
      }

      if (args.userIds?.length) {
        void baseQuery.whereIn(`${TableName.ApprovalPolicyStepApprovers}.userId`, args.userIds);
      } else if (args.groupId) {
        void baseQuery.where(`${TableName.ApprovalPolicyStepApprovers}.groupId`, args.groupId);
      } else {
        return [];
      }

      const rows = await baseQuery
        .distinct(`${TableName.ApprovalPolicies}.id`, `${TableName.ApprovalPolicies}.name`)
        .select<{ id: string; name: string }[]>();

      return rows;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find policies where subject is approver" });
    }
  };

  // Single-query check: is the user (directly, or via any of their groups) an approver
  // on any policy in the project? Used to gate approver-only UI.
  const isProjectApprover = async (args: {
    projectId: string;
    userId: string;
    groupIds: string[];
    type?: string;
    scopeType?: string;
  }): Promise<boolean> => {
    try {
      const dbInstance = db.replicaNode();

      const query = dbInstance(TableName.ApprovalPolicies)
        .where(`${TableName.ApprovalPolicies}.projectId`, args.projectId)
        .innerJoin(
          TableName.ApprovalPolicySteps,
          `${TableName.ApprovalPolicySteps}.policyId`,
          `${TableName.ApprovalPolicies}.id`
        )
        .innerJoin(
          TableName.ApprovalPolicyStepApprovers,
          `${TableName.ApprovalPolicyStepApprovers}.policyStepId`,
          `${TableName.ApprovalPolicySteps}.id`
        );

      if (typeof args.type === "string") {
        void query.where(`${TableName.ApprovalPolicies}.type`, args.type);
      }
      if (typeof args.scopeType === "string") {
        void query.where(`${TableName.ApprovalPolicies}.scopeType`, args.scopeType);
      }

      void query.where((qb) => {
        void qb.where(`${TableName.ApprovalPolicyStepApprovers}.userId`, args.userId);
        if (args.groupIds.length) {
          void qb.orWhereIn(`${TableName.ApprovalPolicyStepApprovers}.groupId`, args.groupIds);
        }
      });

      const row = (await query.select(`${TableName.ApprovalPolicies}.id`).first()) as { id: string } | undefined;
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check project approver" });
    }
  };

  // Of the given scopes, those whose policy can grant a request: it has an approver or an auto-approval rule.
  // A policy row with neither does not count as "configured".
  // Scopes whose policy has an approver or an auto-approval rule, and whether it has an approver
  const findRequestableScopes = async (args: {
    type: string;
    scopeType: string;
    scopeIds: string[];
  }): Promise<{ scopeId: string; hasApprovers: boolean }[]> => {
    try {
      if (!args.scopeIds.length) return [];
      const dbInstance = db.replicaNode();

      const rows = (await dbInstance(TableName.ApprovalPolicies)
        .where(`${TableName.ApprovalPolicies}.type`, args.type)
        .where(`${TableName.ApprovalPolicies}.scopeType`, args.scopeType)
        .whereIn(`${TableName.ApprovalPolicies}.scopeId`, args.scopeIds)
        .where((qb) => {
          void qb
            .whereExists((sub) => {
              void sub
                .select(dbInstance.raw("1"))
                .from(TableName.ApprovalPolicySteps)
                .innerJoin(
                  TableName.ApprovalPolicyStepApprovers,
                  `${TableName.ApprovalPolicyStepApprovers}.policyStepId`,
                  `${TableName.ApprovalPolicySteps}.id`
                )
                .whereRaw("??.?? = ??.??", [
                  TableName.ApprovalPolicySteps,
                  "policyId",
                  TableName.ApprovalPolicies,
                  "id"
                ]);
            })
            .orWhereExists((sub) => {
              void sub
                .select(dbInstance.raw("1"))
                .from(TableName.ApprovalPolicyAutoApprovalRules)
                .whereRaw("??.?? = ??.??", [
                  TableName.ApprovalPolicyAutoApprovalRules,
                  "policyId",
                  TableName.ApprovalPolicies,
                  "id"
                ]);
            });
        })
        .select(`${TableName.ApprovalPolicies}.scopeId`)
        .select(
          dbInstance.raw(
            `bool_or(exists (select 1 from ?? inner join ?? on ??.?? = ??.?? where ??.?? = ??.??)) as "hasApprovers"`,
            [
              TableName.ApprovalPolicySteps,
              TableName.ApprovalPolicyStepApprovers,
              TableName.ApprovalPolicyStepApprovers,
              "policyStepId",
              TableName.ApprovalPolicySteps,
              "id",
              TableName.ApprovalPolicySteps,
              "policyId",
              TableName.ApprovalPolicies,
              "id"
            ]
          )
        )
        .groupBy(`${TableName.ApprovalPolicies}.scopeId`)) as { scopeId: string | null; hasApprovers: boolean }[];

      return rows.flatMap((r) => (r.scopeId ? [{ scopeId: r.scopeId, hasApprovers: Boolean(r.hasApprovers) }] : []));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find requestable scopes" });
    }
  };

  const deleteBypassersBySubject = async (
    args: {
      projectId: string;
      scopeType?: string;
      scopeId?: string;
      userId?: string;
      groupId?: string;
    },
    tx?: Knex
  ): Promise<void> => {
    try {
      if (!args.userId && !args.groupId) return;

      const conn = tx || db;

      const policyIdsQuery = conn(TableName.ApprovalPolicies).where(
        `${TableName.ApprovalPolicies}.projectId`,
        args.projectId
      );

      if (typeof args.scopeType === "string") {
        void policyIdsQuery.where(`${TableName.ApprovalPolicies}.scopeType`, args.scopeType);
        if (typeof args.scopeId === "string") {
          void policyIdsQuery.where(`${TableName.ApprovalPolicies}.scopeId`, args.scopeId);
        }
      }

      const policyIds = (await policyIdsQuery.select<{ id: string }[]>(`${TableName.ApprovalPolicies}.id`)).map(
        (p) => p.id
      );
      if (policyIds.length === 0) return;

      const deleteQuery = conn(TableName.ApprovalPolicyBypassers).whereIn("policyId", policyIds);
      if (args.userId) {
        void deleteQuery.andWhere("userId", args.userId);
      } else if (args.groupId) {
        void deleteQuery.andWhere("groupId", args.groupId);
      }
      await deleteQuery.delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete bypassers by subject" });
    }
  };

  const deleteStepApproversBySubject = async (
    args: {
      projectId: string;
      scopeType?: string;
      scopeId?: string;
      userId?: string;
      groupId?: string;
    },
    tx?: Knex
  ): Promise<{ id: string; name: string }[]> => {
    try {
      if (!args.userId && !args.groupId) return [];

      const conn = tx || db;

      const policiesToTouchQuery = conn(TableName.ApprovalPolicies)
        .where(`${TableName.ApprovalPolicies}.projectId`, args.projectId)
        .innerJoin(
          TableName.ApprovalPolicySteps,
          `${TableName.ApprovalPolicySteps}.policyId`,
          `${TableName.ApprovalPolicies}.id`
        )
        .innerJoin(
          TableName.ApprovalPolicyStepApprovers,
          `${TableName.ApprovalPolicyStepApprovers}.policyStepId`,
          `${TableName.ApprovalPolicySteps}.id`
        );

      if (typeof args.scopeType === "string") {
        void policiesToTouchQuery.where(`${TableName.ApprovalPolicies}.scopeType`, args.scopeType);
        if (typeof args.scopeId === "string") {
          void policiesToTouchQuery.where(`${TableName.ApprovalPolicies}.scopeId`, args.scopeId);
        }
      }

      if (args.userId) {
        void policiesToTouchQuery.where(`${TableName.ApprovalPolicyStepApprovers}.userId`, args.userId);
      } else if (args.groupId) {
        void policiesToTouchQuery.where(`${TableName.ApprovalPolicyStepApprovers}.groupId`, args.groupId);
      }

      const affectedPolicies = (await policiesToTouchQuery
        .distinct(`${TableName.ApprovalPolicies}.id`, `${TableName.ApprovalPolicies}.name`)
        .select<{ id: string; name: string }[]>()) as { id: string; name: string }[];

      if (affectedPolicies.length === 0) return [];

      const affectedPolicyIds = affectedPolicies.map((p) => p.id);

      const stepIds = (
        await conn(TableName.ApprovalPolicySteps).whereIn("policyId", affectedPolicyIds).select<{ id: string }[]>("id")
      ).map((s) => s.id);

      if (stepIds.length === 0) return affectedPolicies;

      const deleteQuery = conn(TableName.ApprovalPolicyStepApprovers).whereIn("policyStepId", stepIds);
      if (args.userId) {
        void deleteQuery.andWhere("userId", args.userId);
      } else if (args.groupId) {
        void deleteQuery.andWhere("groupId", args.groupId);
      }
      await deleteQuery.delete();

      return affectedPolicies;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete step approvers by subject" });
    }
  };

  const deleteUserStepApproversInProjects = async (
    args: { projectIds: string[]; userIds: string[]; scopeTypes: string[] },
    tx?: Knex
  ): Promise<void> => {
    try {
      if (!args.projectIds.length || !args.userIds.length || !args.scopeTypes.length) return;

      const conn = tx || db;

      const stepIds = conn(TableName.ApprovalPolicies)
        .whereIn(`${TableName.ApprovalPolicies}.projectId`, args.projectIds)
        .whereIn(`${TableName.ApprovalPolicies}.scopeType`, args.scopeTypes)
        .innerJoin(
          TableName.ApprovalPolicySteps,
          `${TableName.ApprovalPolicySteps}.policyId`,
          `${TableName.ApprovalPolicies}.id`
        )
        .select(`${TableName.ApprovalPolicySteps}.id`);

      await conn(TableName.ApprovalPolicyStepApprovers)
        .whereIn("policyStepId", stepIds)
        .whereIn("userId", args.userIds)
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete user step approvers in projects" });
    }
  };

  // Selected in the query (pending deletion included): org exit can't bind a large org's project ids.
  const orgProjectIds = (conn: Knex, orgIds: string[]) =>
    conn(TableName.Project).whereRaw(`?? = ANY(?::uuid[])`, ["orgId", orgIds]).select("id");

  const deleteUserStepApproversInOrgs = async (
    args: { orgIds: string[]; userIds: string[]; scopeTypes: string[] },
    tx?: Knex
  ): Promise<void> => {
    try {
      if (!args.orgIds.length || !args.userIds.length || !args.scopeTypes.length) return;
      const conn = tx || db;
      const stepIds = conn(TableName.ApprovalPolicies)
        .whereIn(`${TableName.ApprovalPolicies}.projectId`, orgProjectIds(conn, args.orgIds))
        .whereIn(`${TableName.ApprovalPolicies}.scopeType`, args.scopeTypes)
        .innerJoin(
          TableName.ApprovalPolicySteps,
          `${TableName.ApprovalPolicySteps}.policyId`,
          `${TableName.ApprovalPolicies}.id`
        )
        .select(`${TableName.ApprovalPolicySteps}.id`);
      await conn(TableName.ApprovalPolicyStepApprovers)
        .whereIn("policyStepId", stepIds)
        .whereIn("userId", args.userIds)
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete user step approvers in orgs" });
    }
  };

  const deleteUserBypassersInOrgs = async (
    args: { orgIds: string[]; userIds: string[]; scopeTypes: string[] },
    tx?: Knex
  ): Promise<void> => {
    try {
      if (!args.orgIds.length || !args.userIds.length || !args.scopeTypes.length) return;
      const conn = tx || db;
      const policyIds = conn(TableName.ApprovalPolicies)
        .whereIn("projectId", orgProjectIds(conn, args.orgIds))
        .whereIn("scopeType", args.scopeTypes)
        .select("id");
      await conn(TableName.ApprovalPolicyBypassers)
        .whereIn("policyId", policyIds)
        .whereIn("userId", args.userIds)
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete user bypassers in orgs" });
    }
  };

  const countPkiPoliciesInOrgTree = async (orgId: string, tx?: Knex) => {
    const conn = tx || db;
    const [result] = (await conn(TableName.ApprovalPolicies)
      .whereIn("type", PKI_APPROVAL_POLICY_TYPES)
      .where((qb) => {
        void qb.whereNull("scopeType").orWhereNot("scopeType", ApprovalPolicyScope.Signer);
      })
      .whereIn("projectId", certManagerProjectIdsInOrgTree(conn, orgId))
      .count("id as count")) as unknown as [{ count: string }];
    return Number(result.count);
  };

  return {
    ...orm,
    primaryNode: () => db.primaryNode(),
    findByIdForUpdate,
    countPkiPoliciesInOrgTree,
    findByIdForShare,
    findCertificatePoliciesForUpdate,
    findStepsByPolicyId,
    findBypassersByPolicyId,
    findBypassersByPolicyIds,
    findByProjectId,
    findSecretAccessPoliciesByEnvId,
    findPoliciesWhereSubjectIsApprover,
    isProjectApprover,
    findRequestableScopes,
    deleteStepApproversBySubject,
    deleteBypassersBySubject,
    deleteUserStepApproversInProjects,
    deleteUserStepApproversInOrgs,
    deleteUserBypassersInOrgs
  };
};

// Approval Policy Steps
export type TApprovalPolicyStepsDALFactory = ReturnType<typeof approvalPolicyStepsDALFactory>;
export const approvalPolicyStepsDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalPolicySteps);
  return orm;
};

// Approval Policy Step Approvers
export type TApprovalPolicyStepApproversDALFactory = ReturnType<typeof approvalPolicyStepApproversDALFactory>;
export const approvalPolicyStepApproversDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalPolicyStepApprovers);
  return orm;
};

// Approval Policy Bypassers
export type TApprovalPolicyBypassersDALFactory = ReturnType<typeof approvalPolicyBypassersDALFactory>;
export const approvalPolicyBypassersDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalPolicyBypassers);
  return orm;
};

// Approval Policy Secret Environments
export type TApprovalPolicySecretEnvironmentDALFactory = ReturnType<typeof approvalPolicySecretEnvironmentDALFactory>;
export const approvalPolicySecretEnvironmentDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.ApprovalPolicySecretEnvironment);

  const findPolicyByEnvIdsAndSecretPath = async (
    { envIds, secretPath, excludePolicyId }: { envIds: string[]; secretPath: string; excludePolicyId?: string },
    tx?: Knex
  ) => {
    try {
      const doc = (await (tx || db.replicaNode())(TableName.ApprovalPolicySecretEnvironment)
        .join(
          TableName.ApprovalPolicies,
          `${TableName.ApprovalPolicies}.id`,
          `${TableName.ApprovalPolicySecretEnvironment}.policyId`
        )
        .where(`${TableName.ApprovalPolicies}.type`, ApprovalPolicyType.SecretAccess)
        .where((qb) => {
          if (excludePolicyId) void qb.whereNot(`${TableName.ApprovalPolicies}.id`, excludePolicyId);
        })
        .whereIn(`${TableName.ApprovalPolicySecretEnvironment}.envId`, envIds)
        .where(`${TableName.ApprovalPolicySecretEnvironment}.secretPath`, secretPath)
        .select(
          db.ref("id").withSchema(TableName.ApprovalPolicies).as("policyId"),
          db.ref("name").withSchema(TableName.ApprovalPolicies).as("policyName"),
          db.ref("envId").withSchema(TableName.ApprovalPolicySecretEnvironment)
        )
        .first()) as { policyId: string; policyName: string; envId: string } | undefined;

      return doc;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy by env ids and secret path" });
    }
  };

  const findSecretChangePolicyByEnvIdsAndSecretPath = async (
    { envIds, secretPath, excludePolicyId }: { envIds: string[]; secretPath: string; excludePolicyId?: string },
    tx?: Knex
  ) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.ApprovalPolicies)
        .join(
          TableName.ApprovalPolicySecretEnvironment,
          `${TableName.ApprovalPolicySecretEnvironment}.policyId`,
          `${TableName.ApprovalPolicies}.id`
        )
        .join(TableName.Environment, function joinActiveEnvForSecretChangePolicy() {
          this.on(`${TableName.ApprovalPolicySecretEnvironment}.envId`, `${TableName.Environment}.id`).andOnNull(
            `${TableName.Environment}.deleteAfter`
          );
        })
        .where(`${TableName.ApprovalPolicies}.type`, ApprovalPolicyType.SecretChange)
        .whereIn(`${TableName.ApprovalPolicySecretEnvironment}.envId`, envIds)
        .where((qb) => {
          if (excludePolicyId) void qb.whereNot(`${TableName.ApprovalPolicies}.id`, excludePolicyId);
        })
        .select(selectAllTableCols(TableName.ApprovalPolicies))
        .select(db.ref("secretPath").withSchema(TableName.ApprovalPolicySecretEnvironment).as("policySecretPath"))
        .select(db.ref("name").withSchema(TableName.Environment).as("envName"))
        .select(db.ref("slug").withSchema(TableName.Environment).as("envSlug"))
        .select(db.ref("id").withSchema(TableName.Environment).as("environmentId"));

      // Compared in code because a policy stored as "prod" governs the same folder as "/prod".
      const canonicalSecretPath = canonicalizeSecretPathPattern(secretPath);
      const formattedDocs = sqlNestRelationships({
        data: docs.filter((doc) => canonicalizeSecretPathPattern(doc.policySecretPath) === canonicalSecretPath),
        key: "id",
        parentMapper: (data) => ApprovalPoliciesSchema.parse(data),
        childrenMapper: [
          {
            key: "environmentId",
            label: "environments" as const,
            mapper: ({ environmentId: id, envName, envSlug }) => ({
              id,
              name: envName,
              slug: envSlug
            })
          }
        ]
      });
      return formattedDocs?.[0];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find secret change approval policy by env ids and secret path" });
    }
  };

  const findPolicyByEnvId = async (envId: string, tx?: Knex) => {
    try {
      const doc = (await (tx || db.replicaNode())(TableName.ApprovalPolicySecretEnvironment)
        .join(
          TableName.ApprovalPolicies,
          `${TableName.ApprovalPolicies}.id`,
          `${TableName.ApprovalPolicySecretEnvironment}.policyId`
        )
        .where(`${TableName.ApprovalPolicySecretEnvironment}.envId`, envId)
        .select(
          db.ref("name").withSchema(TableName.ApprovalPolicies).as("policyName"),
          db.ref("type").withSchema(TableName.ApprovalPolicies).as("policyType")
        )
        .first()) as { policyName: string; policyType: ApprovalPolicyType } | undefined;

      return doc;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy by env id" });
    }
  };

  const findByPolicyIdForUpdate = async (policyId: string, tx: Knex) => {
    try {
      return await tx(TableName.ApprovalPolicySecretEnvironment).forUpdate().where({ policyId }).orderBy("id", "asc");
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy secret environments by policy id for update" });
    }
  };

  // A policy has one row per environment and secret path, so this counts distinct policies, not rows.
  const countPoliciesByEnvIds = async (envIds: string[], tx?: Knex): Promise<Record<string, number>> => {
    try {
      const rows = (await (tx || db.replicaNode())(TableName.ApprovalPolicySecretEnvironment)
        .whereIn("envId", envIds)
        .groupBy("envId")
        .select("envId")
        .countDistinct({ count: "policyId" })) as { envId: string; count: string | number }[];
      return Object.fromEntries(rows.map((row) => [row.envId, Number(row.count)]));
    } catch (error) {
      throw new DatabaseError({ error, name: "Count approval policies by environment" });
    }
  };

  return {
    ...orm,
    findPolicyByEnvIdsAndSecretPath,
    findSecretChangePolicyByEnvIdsAndSecretPath,
    findPolicyByEnvId,
    findByPolicyIdForUpdate,
    countPoliciesByEnvIds
  };
};
