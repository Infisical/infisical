import { Knex } from "knex";

import { AccessScope, RESOURCE_SCOPE, TableName, TAdditionalPrivileges } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import type { ApprovalPolicyType } from "@app/domains/platform/approvals/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import { TMembershipScope } from "../models/membership";
import { Privilege } from "../models/privilege";
import {
  TActorPrivilegeScope,
  TDeletedPrivileges,
  TOrgActors,
  TPrivilegeApprovalStatus,
  TPrivilegeHolderFilter,
  TPrivilegeStore
} from "../services/dependencies";
import { GROUP_MEMBER_TABLES, MEMBERSHIP_ACTOR_COLUMNS, PRIVILEGE_ACTOR_COLUMNS } from "./actor-columns";

// JSON text, or the driver sends a JS array as a Postgres array literal.
const writable = (privilege: Privilege) => {
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...row } = privilege.toJSON();
  return { ...row, permissions: JSON.stringify(row.permissions ?? []) };
};

const actorColumn = (scope: TActorPrivilegeScope) => PRIVILEGE_ACTOR_COLUMNS[scope.actor.type];

// Skips folder grants (folderId set) unless asked: those aren't managed here.
const ofActor = (knex: Knex, scope: TActorPrivilegeScope, includeFolderGrants = false) => {
  const query = knex<TAdditionalPrivileges>(TableName.AdditionalPrivilege)
    .where(`${TableName.AdditionalPrivilege}.projectId`, scope.projectId)
    .where(`${TableName.AdditionalPrivilege}.${actorColumn(scope)}`, scope.actor.id);
  return includeFolderGrants ? query : query.whereNull(`${TableName.AdditionalPrivilege}.folderId`);
};

const hasExpired = (qb: Knex.QueryBuilder) => {
  void qb
    .where(`${TableName.AdditionalPrivilege}.isTemporary`, true)
    .where(`${TableName.AdditionalPrivilege}.temporaryAccessEndTime`, "<=", new Date());
};

// Declared exception: the approval listing and status lookups read approval tables. The grant hot path uses
// GrantStore, not this.

const NONE_DELETED: TDeletedPrivileges = { count: 0, grantIds: [] };

const grantIdsOf = (rows: { grantId?: string | null }[]): string[] =>
  rows.map((row) => row.grantId).filter((grantId): grantId is string => Boolean(grantId));

// Type-only on purpose: a value import loads Approvals, which loads Projects, which needs this domain loaded first.
const SECRET_ACCESS_POLICY_TYPE: `${ApprovalPolicyType.SecretAccess}` = "secret-access";

export class PrivilegeStore implements TPrivilegeStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<Privilege | null> {
    try {
      const row = await this.connection
        .reader(options)<TAdditionalPrivileges>(TableName.AdditionalPrivilege)
        .where({ id })
        .first();
      return row ? Privilege.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPrivilegeById" });
    }
  }

  async findByNameInProject(
    { projectId, name }: { projectId: string; name: string },
    options?: TReadOptions
  ): Promise<Privilege | null> {
    try {
      const row = await this.connection
        .reader(options)<TAdditionalPrivileges>(TableName.AdditionalPrivilege)
        .where({ projectId, name })
        .first();
      return row ? Privilege.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPrivilegeByNameInProject" });
    }
  }

  async findForActor(
    input: TActorPrivilegeScope & ({ id: string } | { name: string }) & { includeFolderGrants?: boolean },
    options?: TReadOptions
  ): Promise<Privilege | null> {
    try {
      const query = ofActor(this.connection.reader(options), input, input.includeFolderGrants);
      if ("id" in input) void query.where(`${TableName.AdditionalPrivilege}.id`, input.id);
      else void query.where(`${TableName.AdditionalPrivilege}.name`, input.name);
      const row = await query.first();
      return row ? Privilege.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindActorPrivilege" });
    }
  }

  async listForActor(scope: TActorPrivilegeScope, options?: TReadOptions): Promise<Privilege[]> {
    try {
      const rows = await ofActor(this.connection.reader(options), scope);
      return rows.map((row) => Privilege.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListActorPrivileges" });
    }
  }

  async findUserIdsWithActivePrivilege(
    { projectId, userIds }: TPrivilegeHolderFilter,
    options?: TReadOptions
  ): Promise<Set<string>> {
    if (!userIds.length) return new Set();
    try {
      const knex = this.connection.reader(options);
      const rows = await knex<TAdditionalPrivileges>(TableName.AdditionalPrivilege)
        .where({ projectId })
        .where(inList(knex, "actorUserId", userIds, "uuid"))
        .whereNull("folderId")
        .whereNot(hasExpired)
        .distinct("actorUserId");
      return new Set(rows.flatMap(({ actorUserId }) => (actorUserId ? [actorUserId] : [])));
    } catch (error) {
      throw new DatabaseError({ error, name: "FindUserIdsWithActivePrivilege" });
    }
  }

  async countForActor(scope: TActorPrivilegeScope, options?: TReadOptions): Promise<number> {
    try {
      // Nothing reaps expired temporary privileges (approved access requests leave one each), so skip them here.
      const result = await ofActor(this.connection.reader(options), scope)
        .whereNot(hasExpired)
        .count({ count: "*" })
        .first();
      return toCount((result as { count?: string | number } | undefined)?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountActorPrivileges" });
    }
  }

  async listForActorWithApprovalStatus(
    scope: TActorPrivilegeScope,
    options?: TReadOptions
  ): Promise<{ privilege: Privilege; approval: TPrivilegeApprovalStatus }[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await ofActor(knex, scope)
        .leftJoin(
          TableName.ApprovalRequestGrants,
          `${TableName.AdditionalPrivilege}.grantId`,
          `${TableName.ApprovalRequestGrants}.id`
        )
        .leftJoin(TableName.ApprovalRequests, (join) => {
          join
            .on(`${TableName.ApprovalRequestGrants}.requestId`, `${TableName.ApprovalRequests}.id`)
            .andOnVal(`${TableName.ApprovalRequests}.type`, SECRET_ACCESS_POLICY_TYPE);
        })
        .select(selectAllTableCols(TableName.AdditionalPrivilege))
        .select(
          knex.ref("id").withSchema(TableName.ApprovalRequests).as("approvalRequestId"),
          knex.ref("policyId").withSchema(TableName.ApprovalRequests).as("approvalPolicyId")
        )) as (TAdditionalPrivileges & { approvalRequestId?: string | null; approvalPolicyId?: string | null })[];

      const policyIds = [...new Set(rows.map((row) => row.approvalPolicyId).filter(Boolean))] as string[];
      const approversByPolicyId = new Map<string, string[]>();
      if (policyIds.length) {
        const approverRows = (await knex(TableName.ApprovalPolicySteps)
          .whereIn(`${TableName.ApprovalPolicySteps}.policyId`, policyIds)
          .join(
            TableName.ApprovalPolicyStepApprovers,
            `${TableName.ApprovalPolicySteps}.id`,
            `${TableName.ApprovalPolicyStepApprovers}.policyStepId`
          )
          .leftJoin(
            TableName.UserGroupMembership,
            `${TableName.ApprovalPolicyStepApprovers}.groupId`,
            `${TableName.UserGroupMembership}.groupId`
          )
          .select(
            knex.ref("policyId").withSchema(TableName.ApprovalPolicySteps),
            knex.ref("userId").withSchema(TableName.ApprovalPolicyStepApprovers).as("approverUserId"),
            knex.ref("userId").withSchema(TableName.UserGroupMembership).as("groupMemberUserId")
          )) as { policyId: string; approverUserId?: string | null; groupMemberUserId?: string | null }[];
        for (const row of approverRows) {
          const userId = row.approverUserId || row.groupMemberUserId;
          if (userId) {
            const approvers = approversByPolicyId.get(row.policyId) ?? [];
            if (!approvers.includes(userId)) approvers.push(userId);
            approversByPolicyId.set(row.policyId, approvers);
          }
        }
      }

      return rows.map(({ approvalRequestId, approvalPolicyId, ...row }) => ({
        privilege: Privilege.restore(row),
        approval: {
          isLinkedToAccessApproval: Boolean(approvalRequestId),
          accessApprovalRequestId: approvalRequestId ?? null,
          policyApproverUserIds: approvalPolicyId ? (approversByPolicyId.get(approvalPolicyId) ?? []) : []
        }
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListActorPrivilegesWithApprovalStatus" });
    }
  }

  async isLinkedToAccessApproval(id: string, options?: TReadOptions): Promise<boolean> {
    try {
      const knex = this.connection.reader(options);
      const row = await knex(TableName.AdditionalPrivilege)
        .join(
          TableName.ApprovalRequestGrants,
          `${TableName.AdditionalPrivilege}.grantId`,
          `${TableName.ApprovalRequestGrants}.id`
        )
        .join(
          TableName.ApprovalRequests,
          `${TableName.ApprovalRequestGrants}.requestId`,
          `${TableName.ApprovalRequests}.id`
        )
        .where(`${TableName.AdditionalPrivilege}.id`, id)
        .where(`${TableName.ApprovalRequests}.type`, SECRET_ACCESS_POLICY_TYPE)
        .first(knex.ref("id").withSchema(TableName.ApprovalRequests));
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "IsPrivilegeLinkedToAccessApproval" });
    }
  }

  async insert(privilege: Privilege): Promise<Privilege> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.AdditionalPrivilege)
        .insert(writable(privilege))
        .returning("*")) as TAdditionalPrivileges[];
      return Privilege.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertPrivilege" });
    }
  }

  async save(privilege: Privilege): Promise<Privilege> {
    try {
      const { id, ...changes } = writable(privilege);
      const [row] = (await this.connection
        .writer()(TableName.AdditionalPrivilege)
        .where({ id })
        .update(changes)
        .returning("*")) as TAdditionalPrivileges[];
      return Privilege.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "SavePrivilege" });
    }
  }

  async deleteById(id: string): Promise<Privilege | null> {
    try {
      const knex = this.connection.writer();
      const [row] = (await knex(TableName.AdditionalPrivilege).where({ id }).delete().returning("*")) as
        | TAdditionalPrivileges[]
        | [];
      if (!row) return null;
      return Privilege.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "DeletePrivilege" });
    }
  }

  async deleteForActorInScope({
    scope,
    actor
  }: {
    scope: TMembershipScope;
    actor: Actor;
  }): Promise<TDeletedPrivileges> {
    if (!actor.isPrincipalActor() || scope.scope === RESOURCE_SCOPE) return NONE_DELETED;
    try {
      const knex = this.connection.writer();
      const query = knex(TableName.AdditionalPrivilege).where(PRIVILEGE_ACTOR_COLUMNS[actor.type], actor.id);
      if (scope.scope === AccessScope.Project) void query.where("projectId", scope.projectId);
      else void query.where("orgId", scope.orgId).whereNull("projectId");
      const deleted = (await query.delete().returning(["id", "grantId"])) as { id: string; grantId?: string | null }[];
      return { count: deleted.length, grantIds: grantIdsOf(deleted) };
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete actor privileges in scope" });
    }
  }

  // Includes projects pending deletion, so a restore can't bring the privileges back. Declared read of `projects`
  // (id, orgId): a large org has more project ids than a query can bind.
  async deleteForActorsInOrgs({
    orgIds,
    userIds,
    identityIds
  }: {
    orgIds: string[];
    userIds: string[];
    identityIds: string[];
  }): Promise<TDeletedPrivileges> {
    if (!orgIds.length || (!userIds.length && !identityIds.length)) return NONE_DELETED;
    try {
      const knex = this.connection.writer();
      const orgProjects = knex(TableName.Project)
        .where(inList(knex, `${TableName.Project}.orgId`, orgIds, "uuid"))
        .select(`${TableName.Project}.id`);
      let total = 0;
      const grantIds: string[] = [];
      for (const [column, ids] of [
        ["actorUserId", userIds],
        ["actorIdentityId", identityIds]
      ] as const) {
        if (ids.length) {
          // eslint-disable-next-line no-await-in-loop
          const deleted = (await knex(TableName.AdditionalPrivilege)
            .whereIn(column, ids)
            .whereIn("projectId", orgProjects.clone())
            .delete()
            .returning(["id", "grantId"])) as { id: string; grantId?: string | null }[];
          total += deleted.length;
          grantIds.push(...grantIdsOf(deleted));
        }
      }
      return { count: total, grantIds };
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete actor privileges in orgs" });
    }
  }

  // Privileges in the orgs' projects whose holder no longer reaches the project: no project membership of their own and
  // none through a group they are in, pending group members included (GrantStore ignores isPending). One statement per
  // kind, so a membership written at the same time is seen or blocks it, never neither.
  async deleteUnreachableForActorsInOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<TDeletedPrivileges> {
    if (!orgIds.length || (!userIds.length && !identityIds.length)) return NONE_DELETED;
    try {
      const knex = this.connection.writer();
      const orgProjects = knex(TableName.Project)
        .where(inList(knex, `${TableName.Project}.orgId`, orgIds, "uuid"))
        .select(`${TableName.Project}.id`);
      let total = 0;
      const grantIds: string[] = [];
      for (const [kind, ids] of [
        [ActorType.USER, userIds],
        [ActorType.IDENTITY, identityIds]
      ] as const) {
        if (ids.length) {
          const privilegeColumn = `${TableName.AdditionalPrivilege}.${PRIVILEGE_ACTOR_COLUMNS[kind]}`;
          const { table: groupTable, actorColumn: groupActorColumn } = GROUP_MEMBER_TABLES[kind];
          // eslint-disable-next-line no-await-in-loop
          const deleted = (await knex(TableName.AdditionalPrivilege)
            .whereIn(privilegeColumn, ids)
            .whereIn(`${TableName.AdditionalPrivilege}.projectId`, orgProjects.clone())
            .whereNotExists((reach) => {
              void reach
                .select(knex.raw("1"))
                .from(TableName.Membership)
                .where(`${TableName.Membership}.scope`, AccessScope.Project)
                .whereRaw("??.?? = ??.??", [
                  TableName.Membership,
                  "scopeProjectId",
                  TableName.AdditionalPrivilege,
                  "projectId"
                ])
                .where((holder) => {
                  void holder
                    .whereRaw("??.?? = ??", [TableName.Membership, MEMBERSHIP_ACTOR_COLUMNS[kind], privilegeColumn])
                    .orWhereIn(
                      `${TableName.Membership}.actorGroupId`,
                      knex(groupTable)
                        .select(`${groupTable}.groupId`)
                        .whereRaw("??.?? = ??", [groupTable, groupActorColumn, privilegeColumn])
                    );
                });
            })
            .delete()
            .returning(["id", "grantId"])) as { id: string; grantId?: string | null }[];
          total += deleted.length;
          grantIds.push(...grantIdsOf(deleted));
        }
      }
      return { count: total, grantIds };
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete unreachable actor privileges in orgs" });
    }
  }
}
