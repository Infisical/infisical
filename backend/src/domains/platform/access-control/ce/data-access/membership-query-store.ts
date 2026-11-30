import { Knex } from "knex";

import { AccessScope, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";

import { activeOrgsOf } from "../models/active-org-memberships";
import { TAdminCountScope, TGrantActor, TMembershipQueryStore, TReachableProject } from "../services/dependencies";

const actorColumns = (actor: TGrantActor) =>
  actor.type === ActorType.USER
    ? ({ actorColumn: "actorUserId", groupTable: TableName.UserGroupMembership, groupActorColumn: "userId" } as const)
    : ({
        actorColumn: "actorIdentityId",
        groupTable: TableName.IdentityGroupMembership,
        groupActorColumn: "identityId"
      } as const);

// Scope-generic reads over memberships for the checks writes depend on. Every caller runs them inside its `run`, so
// they read the transaction (primary), never a lagging replica.
export class MembershipQueryStore implements TMembershipQueryStore {
  constructor(private readonly connection: TStoreConnection) {}

  async countLiveRoleHolders(
    {
      scope,
      role,
      excludeMembershipIds = [],
      onlyMembershipIds
    }: { scope: TAdminCountScope; role: string; excludeMembershipIds?: string[]; onlyMembershipIds?: string[] },
    options?: TReadOptions
  ): Promise<number> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Membership)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .where(`${TableName.Membership}.isActive`, true)
        .where(`${TableName.MembershipRole}.role`, role);
      if (scope.scope === "org") {
        // Frozen with membership-user-dal.countActiveAdmins: only users keep an org administered, and only
        // permanently.
        void query
          .where(`${TableName.Membership}.scope`, AccessScope.Organization)
          .where(`${TableName.Membership}.scopeOrgId`, scope.orgId)
          .whereNotNull(`${TableName.Membership}.actorUserId`)
          .where(`${TableName.MembershipRole}.isTemporary`, false);
      } else {
        // Every actor kind counts, and a temporary role only until it ends.
        void query
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(`${TableName.Membership}.scopeProjectId`, scope.projectId)
          .where((qb) => {
            void qb
              .where(`${TableName.MembershipRole}.isTemporary`, false)
              .orWhere(`${TableName.MembershipRole}.temporaryAccessEndTime`, ">", new Date());
          });
      }
      if (excludeMembershipIds.length) void query.whereNotIn(`${TableName.Membership}.id`, excludeMembershipIds);
      if (onlyMembershipIds) void query.whereIn(`${TableName.Membership}.id`, onlyMembershipIds);
      const result = (await query.countDistinct(`${TableName.Membership}.id as count`).first()) as
        | { count: string | number }
        | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count live role holders" });
    }
  }

  // An active direct org row, or no direct row and an active group holding one. A deactivated direct member stays
  // out even with a group path, matching how effective org membership resolves the direct row first.
  async findActorsWithActiveOrgAccess(
    { orgId, userIds, identityIds }: { orgId: string; userIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }> {
    try {
      const knex = this.connection.reader(options);
      return {
        userIds: await MembershipQueryStore.active(knex, orgId, userIds, "actorUserId", "user"),
        identityIds: await MembershipQueryStore.active(knex, orgId, identityIds, "actorIdentityId", "identity")
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find actors with active org access" });
    }
  }

  async findActorsWithOrgAccess(
    { orgId, userIds, identityIds }: { orgId: string; userIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }> {
    try {
      const knex = this.connection.reader(options);
      return {
        userIds: await MembershipQueryStore.reaching(knex, orgId, userIds, "actorUserId", "user"),
        identityIds: await MembershipQueryStore.reaching(knex, orgId, identityIds, "actorIdentityId", "identity")
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find actors with org access" });
    }
  }

  async findReachableProjects(actor: TGrantActor, options?: TReadOptions): Promise<TReachableProject[]> {
    try {
      const knex = this.connection.reader(options);
      const { actorColumn, groupTable, groupActorColumn } = actorColumns(actor);
      const rows = (await knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .whereNotNull(`${TableName.Membership}.scopeProjectId`)
        .where((qb) => {
          void qb
            .where(`${TableName.Membership}.${actorColumn}`, actor.id)
            .orWhereIn(
              `${TableName.Membership}.actorGroupId`,
              knex(groupTable).where(`${groupTable}.${groupActorColumn}`, actor.id).select(`${groupTable}.groupId`)
            );
        })
        .select(
          knex.ref("scopeProjectId").withSchema(TableName.Membership).as("projectId"),
          knex.ref(actorColumn).withSchema(TableName.Membership).as("directActorId")
        )) as { projectId: string; directActorId: string | null }[];
      const reachable = new Map<string, boolean>();
      rows.forEach(({ projectId, directActorId }) => {
        reachable.set(projectId, Boolean(reachable.get(projectId)) || directActorId === actor.id);
      });
      return [...reachable].map(([projectId, isDirect]) => ({ projectId, isDirect }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find reachable projects" });
    }
  }

  async findOrgsWithActiveMembership(
    { actor, orgIds }: { actor: TGrantActor; orgIds: string[] },
    options?: TReadOptions
  ): Promise<Set<string>> {
    if (!orgIds.length) return new Set();
    try {
      const knex = this.connection.reader(options);
      const { actorColumn, groupTable, groupActorColumn } = actorColumns(actor);
      const rows = (await knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .whereIn(`${TableName.Membership}.scopeOrgId`, orgIds)
        .where((qb) => {
          void qb
            .where(`${TableName.Membership}.status`, OrgMembershipStatus.Accepted)
            .orWhereNull(`${TableName.Membership}.status`);
        })
        .where((qb) => {
          void qb
            .where(`${TableName.Membership}.${actorColumn}`, actor.id)
            .orWhereIn(
              `${TableName.Membership}.actorGroupId`,
              knex(groupTable).where(`${groupTable}.${groupActorColumn}`, actor.id).select(`${groupTable}.groupId`)
            );
        })
        .select(
          knex.ref("scopeOrgId").withSchema(TableName.Membership).as("orgId"),
          knex.ref("isActive").withSchema(TableName.Membership),
          knex.ref(actorColumn).withSchema(TableName.Membership).as("directActorId")
        )) as { orgId: string; isActive: boolean; directActorId: string | null }[];
      return activeOrgsOf(rows, actor.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find orgs with active membership" });
    }
  }

  private static async reaching(
    knex: Knex,
    orgId: string,
    ids: string[],
    actorColumn: "actorUserId" | "actorIdentityId",
    kind: "user" | "identity"
  ): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const groupTable = kind === "user" ? TableName.UserGroupMembership : TableName.IdentityGroupMembership;
    const groupActorColumn = kind === "user" ? "userId" : "identityId";
    const orgRows = () =>
      knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId);
    const direct = (await orgRows()
      .whereIn(`${TableName.Membership}.${actorColumn}`, ids)
      .select(knex.ref(actorColumn).withSchema(TableName.Membership).as("actorId"))) as { actorId: string }[];
    const viaGroup = (await orgRows()
      .join(groupTable, `${groupTable}.groupId`, `${TableName.Membership}.actorGroupId`)
      .whereIn(`${groupTable}.${groupActorColumn}`, ids)
      .select(knex.ref(groupActorColumn).withSchema(groupTable).as("actorId"))) as { actorId: string }[];
    return new Set([...direct, ...viaGroup].map((row) => row.actorId));
  }

  private static async active(
    knex: Knex,
    orgId: string,
    ids: string[],
    actorColumn: "actorUserId" | "actorIdentityId",
    kind: "user" | "identity"
  ): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const groupTable = kind === "user" ? TableName.UserGroupMembership : TableName.IdentityGroupMembership;
    const groupActorColumn = kind === "user" ? "userId" : "identityId";
    const orgRows = () =>
      knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId);

    const direct = (await orgRows()
      .whereIn(`${TableName.Membership}.${actorColumn}`, ids)
      .select(
        knex.ref(actorColumn).withSchema(TableName.Membership).as("actorId"),
        knex.ref("isActive").withSchema(TableName.Membership)
      )) as { actorId: string; isActive: boolean }[];
    const withDirectRow = new Set(direct.map((row) => row.actorId));
    const viaGroup = (await orgRows()
      .join(groupTable, `${groupTable}.groupId`, `${TableName.Membership}.actorGroupId`)
      .whereIn(`${groupTable}.${groupActorColumn}`, ids)
      .where(`${TableName.Membership}.isActive`, true)
      .select(knex.ref(groupActorColumn).withSchema(groupTable).as("actorId"))) as { actorId: string }[];

    return new Set([
      ...direct.filter((row) => row.isActive).map((row) => row.actorId),
      ...viaGroup.map((row) => row.actorId).filter((actorId) => !withDirectRow.has(actorId))
    ]);
  }
}
