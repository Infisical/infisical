import { Knex } from "knex";

import { AccessScope, OrgMembershipStatus, TableName, TGroups } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";
import { applyScimComparison, generateKnexQueryFromScim, TScimAttributeResolver } from "@app/lib/knex/scim";

import {
  TScimDirectoryStore,
  TScimGroupMember,
  TScimGroupQuery,
  TScimMember,
  TScimMemberQuery,
  TScimOrgMembership
} from "../services/dependencies";

const SCIM_USER_ALIAS = "scim_user_alias";

type TMemberRow = {
  id: string;
  actorUserId: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  email: string | null;
  username: string;
  firstName: string | null;
  lastName: string | null;
  externalId: string | null;
};

type TOrgMembershipRow = {
  id: string;
  actorUserId: string;
  status: string | null;
  isActive: boolean;
  firstName: string | null;
  lastName: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const toMember = (row: TMemberRow): TScimMember => ({
  membershipId: row.id,
  userId: row.actorUserId,
  externalId: row.externalId ?? null,
  username: row.username,
  email: row.email ?? null,
  firstName: row.firstName ?? null,
  lastName: row.lastName ?? null,
  isActive: row.isActive,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});

const toOrgMembership = (row: TOrgMembershipRow): TScimOrgMembership => ({
  membershipId: row.id,
  userId: row.actorUserId,
  isInvited: row.status === OrgMembershipStatus.Invited,
  isActive: row.isActive,
  firstName: row.firstName ?? null,
  lastName: row.lastName ?? null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});

// Reads the people and groups of an org the way the SCIM protocol addresses them. A declared cross-domain read of
// memberships, users, user_aliases, groups and user_group_membership (see ../../AGENTS.md).
export class ScimDirectoryStore implements TScimDirectoryStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listMembers(
    { orgId, aliasType, filter, offset, limit }: TScimMemberQuery & { offset?: number; limit?: number },
    options?: TReadOptions
  ): Promise<TScimMember[]> {
    try {
      const knex = this.connection.reader(options);
      const query = knex
        .select("*")
        .from(this.dedupedMembers(knex, { orgId, aliasType, filter }).as("scim_membership"));
      void query.orderBy("id");
      if (limit) void query.limit(limit);
      if (offset) void query.offset(offset);
      return ((await query) as TMemberRow[]).map(toMember);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find membership with scim filter" });
    }
  }

  async countMembers({ orgId, aliasType, filter }: TScimMemberQuery, options?: TReadOptions): Promise<number> {
    try {
      const knex = this.connection.reader(options);
      const doc = (await this.memberQuery(knex, { orgId, aliasType, filter })
        .query.countDistinct(`${TableName.Membership}.id as count`)
        .first()) as { count?: string | number } | undefined;
      return Number(doc?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count membership with scim filter" });
    }
  }

  async findMember(
    { orgId, aliasType, membershipId }: { orgId: string; aliasType: UserAliasType; membershipId: string },
    options?: TReadOptions
  ): Promise<TScimMember | null> {
    try {
      const knex = this.connection.reader(options);
      const [row] = (await knex
        .select("*")
        .from(this.dedupedMembers(knex, { orgId, aliasType, membershipId }).as("scim_membership"))
        .orderBy("id")) as TMemberRow[];
      return row ? toMember(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find membership with scim filter" });
    }
  }

  async findUserMembership(
    { orgId, userId }: { orgId: string; userId: string },
    options?: TReadOptions
  ): Promise<TScimOrgMembership | null> {
    try {
      const [row] = (await this.orgMemberships(this.connection.reader(options), orgId).where(
        `${TableName.Membership}.actorUserId`,
        userId
      )) as TOrgMembershipRow[];
      return row ? toOrgMembership(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindScimUserMembership" });
    }
  }

  async listGroups(
    { offset, limit, ...query }: TScimGroupQuery & { offset: number; limit: number },
    options?: TReadOptions
  ): Promise<TGroups[]> {
    try {
      const rows = this.groups(this.connection.reader(options), query)
        .select(selectAllTableCols(TableName.Groups))
        .orderBy("id", "asc");
      if (limit) void rows.limit(limit);
      if (offset && offset > 0) void rows.offset(offset);
      return (await rows) as TGroups[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find groups" });
    }
  }

  async countGroups(query: TScimGroupQuery, options?: TReadOptions): Promise<number> {
    try {
      const doc = (await this.groups(this.connection.reader(options), query).count({ count: "*" }).first()) as
        | { count?: string | number }
        | undefined;
      return Number(doc?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count groups" });
    }
  }

  async findGroup({ orgId, groupId }: { orgId: string; groupId: string }, options?: TReadOptions) {
    try {
      const row = (await this.connection.reader(options)(TableName.Groups).where({ id: groupId, orgId }).first()) as
        | TGroups
        | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindScimGroup" });
    }
  }

  async findGroupByName({ orgId, name }: { orgId: string; name: string }, options?: TReadOptions) {
    try {
      const row = (await this.connection.reader(options)(TableName.Groups).where({ name, orgId }).first()) as
        | TGroups
        | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindScimGroupByName" });
    }
  }

  async listGroupMembersInOrg(
    { groupId, orgId }: { groupId: string; orgId: string },
    options?: TReadOptions
  ): Promise<TScimGroupMember[]> {
    try {
      const knex = this.connection.reader(options);
      const groupIdsVisibleInOrg = knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereNotNull(`${TableName.Membership}.actorGroupId`)
        .select(`${TableName.Membership}.actorGroupId`);

      return (await knex(TableName.UserGroupMembership)
        .join(TableName.Groups, `${TableName.UserGroupMembership}.groupId`, `${TableName.Groups}.id`)
        .join(TableName.Membership, `${TableName.UserGroupMembership}.userId`, `${TableName.Membership}.actorUserId`)
        .join(TableName.Users, `${TableName.UserGroupMembership}.userId`, `${TableName.Users}.id`)
        .where(`${TableName.UserGroupMembership}.groupId`, groupId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereIn(`${TableName.UserGroupMembership}.groupId`, groupIdsVisibleInOrg)
        .select(
          knex.ref("id").withSchema(TableName.Membership).as("orgMembershipId"),
          knex.ref("firstName").withSchema(TableName.Users).as("firstName"),
          knex.ref("lastName").withSchema(TableName.Users).as("lastName")
        )) as TScimGroupMember[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find group memberships by group id in org" });
    }
  }

  async listGroupUserIds(groupId: string, options?: TReadOptions): Promise<string[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.UserGroupMembership)
        .where({ groupId })
        .select("userId")) as { userId: string }[];
      return rows.map(({ userId }) => userId);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListScimGroupUserIds" });
    }
  }

  async listOrgMemberships(
    { orgId, membershipIds }: { orgId: string; membershipIds: string[] },
    options?: TReadOptions
  ): Promise<TScimOrgMembership[]> {
    if (!membershipIds.length) return [];
    try {
      const rows = (await this.orgMemberships(this.connection.reader(options), orgId).whereIn(
        `${TableName.Membership}.id`,
        membershipIds
      )) as TOrgMembershipRow[];
      return rows.map(toOrgMembership);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListScimOrgMemberships" });
    }
  }

  async listOrgMembershipsOfUsers(
    { orgId, userIds }: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<TScimOrgMembership[]> {
    if (!userIds.length) return [];
    try {
      const rows = (await this.orgMemberships(this.connection.reader(options), orgId)
        .whereIn(`${TableName.Membership}.actorUserId`, userIds)
        .where(`${TableName.Users}.isGhost`, false)) as TOrgMembershipRow[];
      return rows.map(toOrgMembership);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListScimOrgMembershipsOfUsers" });
    }
  }

  async listGroupOrgMemberships(
    { orgId, groupId }: { orgId: string; groupId: string },
    options?: TReadOptions
  ): Promise<TScimOrgMembership[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await this.orgMemberships(knex, orgId)
        .where(`${TableName.Users}.isGhost`, false)
        .whereExists(
          knex(TableName.UserGroupMembership)
            .select(knex.raw("1"))
            .where(`${TableName.UserGroupMembership}.groupId`, groupId)
            .whereRaw("?? = ??", [`${TableName.UserGroupMembership}.userId`, `${TableName.Membership}.actorUserId`])
        )) as TOrgMembershipRow[];
      return rows.map(toOrgMembership);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListScimGroupOrgMemberships" });
    }
  }

  // eslint-disable-next-line class-methods-use-this
  private orgMemberships(knex: Knex, orgId: string) {
    return knex(TableName.Membership)
      .where(`${TableName.Membership}.scope`, AccessScope.Organization)
      .where(`${TableName.Membership}.scopeOrgId`, orgId)
      .whereNotNull(`${TableName.Membership}.actorUserId`)
      .join(TableName.Users, `${TableName.Users}.id`, `${TableName.Membership}.actorUserId`)
      .select(
        knex.ref("id").withSchema(TableName.Membership),
        knex.ref("actorUserId").withSchema(TableName.Membership),
        knex.ref("status").withSchema(TableName.Membership),
        knex.ref("isActive").withSchema(TableName.Membership),
        knex.ref("createdAt").withSchema(TableName.Membership),
        knex.ref("updatedAt").withSchema(TableName.Membership),
        knex.ref("firstName").withSchema(TableName.Users),
        knex.ref("lastName").withSchema(TableName.Users)
      );
  }

  // eslint-disable-next-line class-methods-use-this
  private groups(knex: Knex, { orgId, name, id }: TScimGroupQuery) {
    return knex(TableName.Groups).where({
      orgId,
      ...(name !== undefined && { name }),
      ...(id !== undefined && { id })
    });
  }

  // One row per membership. When the user has several aliases of the org's SSO type, the one matching the filter wins,
  // then the newest, so userName shows the identifier the identity provider asked about.
  private dedupedMembers(knex: Knex, input: TScimMemberQuery & { membershipId?: string }) {
    const { query, aliasRowMatchesFilter } = this.memberQuery(knex, input);
    const deduped = query
      .distinctOn(`${TableName.Membership}.id`)
      .select(
        knex.ref("id").withSchema(TableName.Membership),
        knex.ref("actorUserId").withSchema(TableName.Membership),
        knex.ref("isActive").withSchema(TableName.Membership),
        knex.ref("createdAt").withSchema(TableName.Membership),
        knex.ref("updatedAt").withSchema(TableName.Membership),
        knex.ref("email").withSchema(TableName.Users),
        knex.ref("username").withSchema(TableName.Users),
        knex.ref("firstName").withSchema(TableName.Users),
        knex.ref("lastName").withSchema(TableName.Users),
        knex.ref("externalId").withSchema(SCIM_USER_ALIAS)
      )
      .orderBy(`${TableName.Membership}.id`);
    if (aliasRowMatchesFilter) {
      void deduped.orderByRaw("CASE WHEN EXISTS (?) THEN 0 ELSE 1 END", [aliasRowMatchesFilter]);
    }
    void deduped.orderBy(`${SCIM_USER_ALIAS}.createdAt`, "desc", "last");
    return deduped;
  }

  // eslint-disable-next-line class-methods-use-this
  private memberQuery(
    knex: Knex,
    { orgId, aliasType, filter, membershipId }: TScimMemberQuery & { membershipId?: string }
  ) {
    const resolveColumn = (attrPath: string) => {
      switch (attrPath) {
        case "id":
          return `${TableName.Membership}.id`;
        case "active":
          return `${TableName.Membership}.isActive`;
        case "name.givenName":
          return `${TableName.Users}.firstName`;
        case "name.familyName":
          return `${TableName.Users}.lastName`;
        case "email.value":
          return `${TableName.Users}.email`;
        default:
          return null;
      }
    };

    // Any of the user's aliases of the org's SSO type may match userName, not only the one shown.
    const resolveFilterAttribute: TScimAttributeResolver = (attrPath) => {
      if (attrPath !== "userName") return resolveColumn(attrPath);
      return (qb, op, value) => {
        const matchingAliases = knex(TableName.UserAliases)
          .select(knex.raw("1"))
          .whereRaw("?? = ??", [`${TableName.UserAliases}.userId`, `${TableName.Membership}.actorUserId`])
          .where(`${TableName.UserAliases}.orgId`, orgId)
          .where(`${TableName.UserAliases}.aliasType`, aliasType);
        if (op === "ne") {
          applyScimComparison(matchingAliases, `${TableName.UserAliases}.externalId`, "eq", value);
          void qb.whereNotExists(matchingAliases);
        } else {
          applyScimComparison(matchingAliases, `${TableName.UserAliases}.externalId`, op, value);
          void qb.whereExists(matchingAliases);
        }
      };
    };

    const resolveDisplayAttribute: TScimAttributeResolver = (attrPath) =>
      attrPath === "userName" ? `${SCIM_USER_ALIAS}.externalId` : resolveColumn(attrPath);

    const query = knex(TableName.Membership)
      .where(`${TableName.Membership}.scopeOrgId`, orgId)
      .where(`${TableName.Membership}.scope`, AccessScope.Organization)
      .whereNotNull(`${TableName.Membership}.actorUserId`)
      .where((qb) => {
        if (membershipId) void qb.where(`${TableName.Membership}.id`, membershipId);
        if (filter) void generateKnexQueryFromScim(qb, filter, resolveFilterAttribute);
      })
      .join(TableName.Users, `${TableName.Users}.id`, `${TableName.Membership}.actorUserId`)
      .join(TableName.Organization, `${TableName.Organization}.id`, `${TableName.Membership}.scopeOrgId`)
      .whereNull(`${TableName.Organization}.rootOrgId`)
      .leftJoin(`${TableName.UserAliases} as ${SCIM_USER_ALIAS}`, function joinScimUserAlias() {
        this.on(`${SCIM_USER_ALIAS}.userId`, "=", `${TableName.Membership}.actorUserId`)
          .andOn(`${SCIM_USER_ALIAS}.orgId`, "=", knex.raw("?", [orgId]))
          .andOn(`${SCIM_USER_ALIAS}.aliasType`, "=", knex.raw("?", [aliasType]));
      })
      .where({ isGhost: false });

    const aliasRowMatchesFilter = filter
      ? knex
          .queryBuilder()
          .select(knex.raw("1"))
          .where((qb) => {
            void generateKnexQueryFromScim(qb, filter, resolveDisplayAttribute);
          })
      : undefined;

    return { query, aliasRowMatchesFilter };
  }
}
