import { Knex } from "knex";

import { AccessScope, TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TAdminCountScope, TMembershipQueryStore } from "../services/dependencies";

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
