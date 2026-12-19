import { Knex } from "knex";

import { TableName, TApprovalPolicies, TApprovalPoliciesInsert } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresConstraintViolation } from "@app/lib/errors/postgres";
import { groupBy } from "@app/lib/fn";

import { ApprovalPolicy, TPolicyEnvelope } from "../models/approval-policy";
import { Approver, TApproverRecord } from "../models/approver";
import { EnforcementLevel } from "../models/enums";
import { TPolicyStepRecord } from "../models/policy-step";
import {
  TApprovalPolicyStore,
  TApproverLookup,
  TApproverSubjectFilter,
  TPolicyCountFilter,
  TPolicyScopeFilter,
  TRequestableScope,
  TUserApproversInScopes
} from "../services/dependencies";

const P = TableName.ApprovalPolicies;
const S = TableName.ApprovalPolicySteps;
const SA = TableName.ApprovalPolicyStepApprovers;
const B = TableName.ApprovalPolicyBypassers;
const R = TableName.ApprovalPolicyAutoApprovalRules;

// One PAM access policy per folder (20260928120000_approval-policies-unique-pam-folder-scope).
const ONE_POLICY_PER_SCOPE_INDEX = "approval_policies_pam_access_scope_unique";

type TStepRow = {
  id: string;
  policyId: string;
  name?: string | null;
  requiredApprovals: number;
  notifyApprovers?: boolean | null;
};

const toModel = (row: TApprovalPolicies, steps: TPolicyStepRecord[], bypassers: TApproverRecord[]) =>
  ApprovalPolicy.restore({
    id: row.id,
    projectId: row.projectId,
    organizationId: row.organizationId,
    type: row.type,
    name: row.name,
    isActive: row.isActive ?? null,
    maxRequestTtl: row.maxRequestTtl ?? null,
    conditions: row.conditions as TPolicyEnvelope<"conditions">,
    constraints: row.constraints as TPolicyEnvelope<"constraints">,
    bypassForMachineIdentities: Boolean(row.bypassForMachineIdentities),
    enforcementLevel: row.enforcementLevel as EnforcementLevel,
    scopeType: row.scopeType ?? null,
    scopeId: row.scopeId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    steps,
    bypassers
  });

// Steps come back in stepNumber order; approvers have no order column, so they come back as stored.
const withRelations = async (knex: Knex, rows: TApprovalPolicies[]): Promise<ApprovalPolicy[]> => {
  if (!rows.length) return [];
  const policyIds = rows.map((row) => row.id);
  const [steps, bypassers] = await Promise.all([
    knex(S)
      .where(inList(knex, `${S}.policyId`, policyIds, "uuid"))
      .orderBy("stepNumber", "asc") as Promise<TStepRow[]>,
    knex(B)
      .where(inList(knex, `${B}.policyId`, policyIds, "uuid"))
      .select("policyId", "userId", "groupId") as Promise<
      { policyId: string; userId: string | null; groupId: string | null }[]
    >
  ]);
  const approvers = steps.length
    ? ((await knex(SA)
        .where(
          inList(
            knex,
            `${SA}.policyStepId`,
            steps.map((step) => step.id),
            "uuid"
          )
        )
        .select("policyStepId", "userId", "groupId")) as {
        policyStepId: string;
        userId: string | null;
        groupId: string | null;
      }[])
    : [];

  const approversByStep = groupBy(approvers, (row) => row.policyStepId);
  const stepsByPolicy = groupBy(steps, (row) => row.policyId);
  const bypassersByPolicy = groupBy(bypassers, (row) => row.policyId);

  return rows.map((row) =>
    toModel(
      row,
      (stepsByPolicy[row.id] ?? []).map((step) => ({
        name: step.name ?? null,
        requiredApprovals: step.requiredApprovals,
        notifyApprovers: step.notifyApprovers ?? null,
        approvers: (approversByStep[step.id] ?? []).map((approver) => Approver.fromColumns(approver).toJSON())
      })),
      (bypassersByPolicy[row.id] ?? []).map((bypasser) => Approver.fromColumns(bypasser).toJSON())
    )
  );
};

const writeSteps = async (knex: Knex, policyId: string, steps: TPolicyStepRecord[]) => {
  for (const [index, step] of steps.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const [stepRow] = (await knex(S)
      .insert({
        policyId,
        stepNumber: index + 1,
        name: step.name,
        requiredApprovals: step.requiredApprovals,
        notifyApprovers: step.notifyApprovers
      })
      .returning("id")) as { id: string }[];
    if (step.approvers.length) {
      // eslint-disable-next-line no-await-in-loop
      await knex(SA).insert(
        step.approvers.map((approver) => ({ policyStepId: stepRow.id, ...Approver.restore(approver).toColumns() }))
      );
    }
  }
};

const writeBypassers = async (knex: Knex, policyId: string, bypassers: TApproverRecord[]) => {
  if (!bypassers.length) return;
  await knex(B).insert(bypassers.map((bypasser) => ({ policyId, ...Approver.restore(bypasser).toColumns() })));
};

// null narrows to project-level policies; a string narrows to that scope type and, when given, that scope.
const whereScope = (query: Knex.QueryBuilder, filter: { scopeType?: string | null; scopeId?: string | null }) => {
  if (filter.scopeType === null) {
    void query.whereNull(`${P}.scopeType`);
  } else if (typeof filter.scopeType === "string") {
    void query.where(`${P}.scopeType`, filter.scopeType);
    if (typeof filter.scopeId === "string") void query.where(`${P}.scopeId`, filter.scopeId);
  }
  return query;
};

// Unlike whereScope, a missing scope type matches every policy and a scope id alone narrows nothing.
const whereScopeType = (query: Knex.QueryBuilder, filter: { scopeType?: string; scopeId?: string }) => {
  if (typeof filter.scopeType === "string") {
    void query.where(`${P}.scopeType`, filter.scopeType);
    if (typeof filter.scopeId === "string") void query.where(`${P}.scopeId`, filter.scopeId);
  }
  return query;
};

const whereSubject = (query: Knex.QueryBuilder, table: string, filter: { userId?: string; groupId?: string }) => {
  if (filter.userId) return query.where(`${table}.userId`, filter.userId);
  return query.where(`${table}.groupId`, filter.groupId as string);
};

const orgProjectIds = (knex: Knex, orgIds: string[]) =>
  knex(TableName.Project).whereRaw(`?? = ANY(?::uuid[])`, ["orgId", orgIds]).select("id");

const rowFields = (policy: ApprovalPolicy) => {
  const record = policy.toJSON();
  return {
    name: record.name,
    maxRequestTtl: record.maxRequestTtl,
    conditions: JSON.stringify(record.conditions),
    constraints: JSON.stringify(record.constraints),
    bypassForMachineIdentities: record.bypassForMachineIdentities,
    enforcementLevel: record.enforcementLevel
  };
};

export class ApprovalPolicyStore implements TApprovalPolicyStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<ApprovalPolicy | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(P).where({ id }).first()) as TApprovalPolicies | undefined;
      return row ? (await withRelations(knex, [row]))[0] : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy" });
    }
  }

  async findByIdForUpdate(id: string): Promise<ApprovalPolicy | null> {
    try {
      const knex = this.connection.writer();
      const row = (await knex(P).where({ id }).forUpdate().first()) as TApprovalPolicies | undefined;
      return row ? (await withRelations(knex, [row]))[0] : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy for update" });
    }
  }

  async findByIdForShare(id: string): Promise<ApprovalPolicy | null> {
    try {
      const knex = this.connection.writer();
      const row = (await knex(P).where({ id }).forShare().first()) as TApprovalPolicies | undefined;
      return row ? (await withRelations(knex, [row]))[0] : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy for share" });
    }
  }

  async listByScope(filter: TPolicyScopeFilter, options?: TReadOptions): Promise<ApprovalPolicy[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await whereScope(
        knex(P).where(`${P}.type`, filter.type).where(`${P}.projectId`, filter.projectId).orderBy(`${P}.id`, "asc"),
        filter
      )) as TApprovalPolicies[];
      return await withRelations(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval policies by scope" });
    }
  }

  async findOneInScope(
    filter: { type: string; scopeType: string | null; scopeId: string | null },
    options?: TReadOptions
  ): Promise<ApprovalPolicy | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(P)
        .where({ type: filter.type, scopeType: filter.scopeType, scopeId: filter.scopeId })
        .first()) as TApprovalPolicies | undefined;
      return row ? (await withRelations(knex, [row]))[0] : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy in scope" });
    }
  }

  async listInScopes(
    filter: { type: string; scopeType: string; scopeIds: string[] },
    options?: TReadOptions
  ): Promise<ApprovalPolicy[]> {
    if (!filter.scopeIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(P)
        .where({ type: filter.type, scopeType: filter.scopeType })
        .where(inList(knex, `${P}.scopeId`, filter.scopeIds, "uuid"))) as TApprovalPolicies[];
      return await withRelations(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval policies in scopes" });
    }
  }

  async listByIds(ids: string[], options?: TReadOptions): Promise<ApprovalPolicy[]> {
    if (!ids.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(P).where(inList(knex, `${P}.id`, ids, "uuid"))) as TApprovalPolicies[];
      return await withRelations(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval policies by ids" });
    }
  }

  async countInProjects(filter: TPolicyCountFilter, options?: TReadOptions): Promise<number> {
    if (!filter.types.length || !filter.projectIds.length) return 0;
    const { excludeScopeType } = filter;
    try {
      const knex = this.connection.reader(options);
      const query = knex(P)
        .whereIn(`${P}.type`, filter.types)
        .where(inList(knex, `${P}.projectId`, filter.projectIds, "text"));
      if (excludeScopeType) {
        void query.where((qb) => {
          void qb.whereNull(`${P}.scopeType`).orWhereNot(`${P}.scopeType`, excludeScopeType);
        });
      }
      const [result] = (await query.count(`${P}.id as count`)) as unknown as [{ count: string }];
      return toCount(result.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count approval policies in projects" });
    }
  }

  async listRequestableScopes(
    filter: { type: string; scopeType: string; scopeIds: string[] },
    options?: TReadOptions
  ): Promise<TRequestableScope[]> {
    if (!filter.scopeIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const hasApprover = (qb: Knex.QueryBuilder) =>
        void qb
          .select(knex.raw("1"))
          .from(S)
          .innerJoin(SA, `${SA}.policyStepId`, `${S}.id`)
          .whereRaw("??.?? = ??.??", [S, "policyId", P, "id"]);
      const rows = (await knex(P)
        .where(`${P}.type`, filter.type)
        .where(`${P}.scopeType`, filter.scopeType)
        .where(inList(knex, `${P}.scopeId`, filter.scopeIds, "uuid"))
        .where((qb) => {
          void qb.whereExists(hasApprover).orWhereExists((sub) => {
            void sub.select(knex.raw("1")).from(R).whereRaw("??.?? = ??.??", [R, "policyId", P, "id"]);
          });
        })
        .select(`${P}.scopeId`)
        .select(
          knex.raw(
            `bool_or(exists (select 1 from ?? inner join ?? on ??.?? = ??.?? where ??.?? = ??.??)) as "hasApprovers"`,
            [S, SA, SA, "policyStepId", S, "id", S, "policyId", P, "id"]
          )
        )
        .groupBy(`${P}.scopeId`)) as { scopeId: string | null; hasApprovers: boolean }[];
      return rows.flatMap((row) =>
        row.scopeId ? [{ scopeId: row.scopeId, hasApprovers: Boolean(row.hasApprovers) }] : []
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "List requestable approval scopes" });
    }
  }

  async isProjectApprover(
    filter: { projectId: string; userId: string; groupIds: string[]; type?: string; scopeType?: string },
    options?: TReadOptions
  ): Promise<boolean> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(P)
        .where(`${P}.projectId`, filter.projectId)
        .innerJoin(S, `${S}.policyId`, `${P}.id`)
        .innerJoin(SA, `${SA}.policyStepId`, `${S}.id`);
      if (typeof filter.type === "string") void query.where(`${P}.type`, filter.type);
      if (typeof filter.scopeType === "string") void query.where(`${P}.scopeType`, filter.scopeType);
      void query.where((qb) => {
        void qb.where(`${SA}.userId`, filter.userId);
        if (filter.groupIds.length) void qb.orWhereIn(`${SA}.groupId`, filter.groupIds);
      });
      return Boolean(await query.select(`${P}.id`).first());
    } catch (error) {
      throw new DatabaseError({ error, name: "Check project approver" });
    }
  }

  async listNamingApprover(filter: TApproverLookup, options?: TReadOptions): Promise<{ id: string; name: string }[]> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(P).innerJoin(S, `${S}.policyId`, `${P}.id`).innerJoin(SA, `${SA}.policyStepId`, `${S}.id`);

      if (filter.projectId) {
        void query.where(`${P}.projectId`, filter.projectId);
      } else if (filter.organizationId) {
        void query.where(`${P}.organizationId`, filter.organizationId);
      } else {
        return [];
      }
      if (filter.type) void query.where(`${P}.type`, filter.type);
      whereScopeType(query, filter);
      if (filter.userIds?.length) {
        void query.whereIn(`${SA}.userId`, filter.userIds);
      } else if (filter.groupId) {
        void query.where(`${SA}.groupId`, filter.groupId);
      } else {
        return [];
      }

      return await query.distinct(`${P}.id`, `${P}.name`).select<{ id: string; name: string }[]>();
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval policies naming an approver" });
    }
  }

  async create(policy: ApprovalPolicy): Promise<ApprovalPolicy> {
    try {
      const knex = this.connection.writer();
      const record = policy.toJSON();
      const [row] = (await knex(P)
        .insert({
          id: record.id,
          projectId: record.projectId,
          organizationId: record.organizationId,
          type: record.type,
          scopeType: record.scopeType,
          scopeId: record.scopeId,
          ...rowFields(policy)
        } as TApprovalPoliciesInsert)
        .returning("*")) as TApprovalPolicies[];
      await writeSteps(knex, record.id, record.steps);
      await writeBypassers(knex, record.id, record.bypassers);
      return toModel(row, record.steps, record.bypassers);
    } catch (error) {
      if (hasPostgresConstraintViolation(error, DatabaseErrorCode.UniqueViolation, ONE_POLICY_PER_SCOPE_INDEX)) {
        throw new RuleViolationError({
          message: "An approval policy already governs this scope. Update it instead of creating another.",
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "Create approval policy" });
    }
  }

  async save(policy: ApprovalPolicy): Promise<ApprovalPolicy> {
    try {
      const knex = this.connection.writer();
      const changes = policy.pendingChanges();
      if (changes.row) await knex(P).where({ id: policy.id }).update(rowFields(policy));
      if (changes.steps) {
        await knex(S).where({ policyId: policy.id }).delete();
        await writeSteps(knex, policy.id, policy.steps);
      }
      if (changes.bypassers) {
        await knex(B).where({ policyId: policy.id }).delete();
        await writeBypassers(knex, policy.id, policy.bypassers);
      }
      const row = (await knex(P).where({ id: policy.id }).first()) as TApprovalPolicies;
      return (await withRelations(knex, [row]))[0];
    } catch (error) {
      throw new DatabaseError({ error, name: "Save approval policy" });
    }
  }

  async deleteById(id: string): Promise<void> {
    try {
      await this.connection.writer()(P).where({ id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete approval policy" });
    }
  }

  async deleteInScope({ type, scopeType, scopeId }: { type?: string; scopeType: string; scopeId: string }) {
    try {
      await this.connection
        .writer()(P)
        .where({ scopeType, scopeId, ...(type !== undefined && { type }) })
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete approval policies in scope" });
    }
  }

  async removeStepApprover(filter: TApproverSubjectFilter): Promise<void> {
    if (!filter.userId && !filter.groupId) return;
    try {
      const knex = this.connection.writer();
      const affected = (await whereSubject(
        whereScopeType(
          knex(P)
            .where(`${P}.projectId`, filter.projectId)
            .innerJoin(S, `${S}.policyId`, `${P}.id`)
            .innerJoin(SA, `${SA}.policyStepId`, `${S}.id`),
          filter
        ),
        SA,
        filter
      )
        .distinct(`${P}.id`, `${P}.name`)
        .select<{ id: string; name: string }[]>()) as { id: string; name: string }[];
      if (!affected.length) return;

      const stepIds = (
        await knex(S)
          .whereIn(
            "policyId",
            affected.map((policy) => policy.id)
          )
          .select<{ id: string }[]>("id")
      ).map((step) => step.id);
      if (!stepIds.length) return;

      await whereSubject(knex(SA).whereIn("policyStepId", stepIds), SA, filter).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete step approvers by subject" });
    }
  }

  async removeBypasser(filter: TApproverSubjectFilter): Promise<void> {
    if (!filter.userId && !filter.groupId) return;
    try {
      const knex = this.connection.writer();
      const policyIds = (
        await whereScopeType(knex(P).where(`${P}.projectId`, filter.projectId), filter).select<{ id: string }[]>(
          `${P}.id`
        )
      ).map((policy) => policy.id);
      if (!policyIds.length) return;

      await whereSubject(knex(B).whereIn("policyId", policyIds), B, filter).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete bypassers by subject" });
    }
  }

  async removeUserStepApprovers({
    projectIds,
    userIds,
    scopeTypes
  }: TUserApproversInScopes & { projectIds: string[] }): Promise<void> {
    if (!projectIds.length || !userIds.length || !scopeTypes.length) return;
    try {
      const knex = this.connection.writer();
      const stepIds = knex(P)
        .whereIn(`${P}.projectId`, projectIds)
        .whereIn(`${P}.scopeType`, scopeTypes)
        .innerJoin(S, `${S}.policyId`, `${P}.id`)
        .select(`${S}.id`);
      await knex(SA).whereIn("policyStepId", stepIds).whereIn("userId", userIds).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete user step approvers in projects" });
    }
  }

  async removeUserStepApproversInOrgs({
    orgIds,
    userIds,
    scopeTypes
  }: TUserApproversInScopes & { orgIds: string[] }): Promise<void> {
    if (!orgIds.length || !userIds.length || !scopeTypes.length) return;
    try {
      const knex = this.connection.writer();
      const stepIds = knex(P)
        .whereIn(`${P}.projectId`, orgProjectIds(knex, orgIds))
        .whereIn(`${P}.scopeType`, scopeTypes)
        .innerJoin(S, `${S}.policyId`, `${P}.id`)
        .select(`${S}.id`);
      await knex(SA).whereIn("policyStepId", stepIds).whereIn("userId", userIds).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete user step approvers in orgs" });
    }
  }

  async removeUserBypassersInOrgs({
    orgIds,
    userIds,
    scopeTypes
  }: TUserApproversInScopes & { orgIds: string[] }): Promise<void> {
    if (!orgIds.length || !userIds.length || !scopeTypes.length) return;
    try {
      const knex = this.connection.writer();
      const policyIds = knex(P)
        .whereIn("projectId", orgProjectIds(knex, orgIds))
        .whereIn("scopeType", scopeTypes)
        .select("id");
      await knex(B).whereIn("policyId", policyIds).whereIn("userId", userIds).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete user bypassers in orgs" });
    }
  }
}
