import { Knex } from "knex";

import { AccessScope, TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { OrderByDirection } from "@app/lib/types";

import {
  GroupMembershipOrderBy,
  TGroupMembershipFilter,
  TGroupMembershipReadStore,
  TGroupMembershipRoleView,
  TGroupMembershipScope,
  TGroupMembershipView
} from "../services/dependencies";

type TGroupMembershipRow = {
  id: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  groupId: string;
  groupName: string;
  groupSlug: string;
  groupOrgId: string | null;
  roleSlug: string | null;
  roleName: string | null;
  membershipRoleId: string;
  membershipRole: string;
  membershipRoleTemporaryMode: string | null;
  membershipRoleIsTemporary: boolean;
  membershipRoleTemporaryRange: string | null;
  membershipRoleTemporaryAccessStartTime: Date | null;
  membershipRoleTemporaryAccessEndTime: Date | null;
  membershipRoleCreatedAt: Date;
  membershipRoleUpdatedAt: Date;
};

// Memberships of groups with their group and roles joined in. One row per role, folded into one view per membership.
const joinedGroupMemberships = (knex: Knex, scope: TGroupMembershipScope) =>
  knex(TableName.Membership)
    .whereNotNull(`${TableName.Membership}.actorGroupId`)
    .join(TableName.Groups, `${TableName.Groups}.id`, `${TableName.Membership}.actorGroupId`)
    .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
    .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
    .where(`${TableName.Membership}.scopeOrgId`, scope.orgId)
    .where((qb) => {
      if (scope.scope === AccessScope.Organization) {
        void qb.where(`${TableName.Membership}.scope`, AccessScope.Organization);
      } else {
        void qb
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(`${TableName.Membership}.scopeProjectId`, scope.projectId);
      }
    });

const selectView = (query: Knex.QueryBuilder, knex: Knex) =>
  query.select(
    knex.ref("id").withSchema(TableName.Membership),
    knex.ref("isActive").withSchema(TableName.Membership),
    knex.ref("createdAt").withSchema(TableName.Membership),
    knex.ref("updatedAt").withSchema(TableName.Membership),
    knex.ref("id").withSchema(TableName.Groups).as("groupId"),
    knex.ref("name").withSchema(TableName.Groups).as("groupName"),
    knex.ref("slug").withSchema(TableName.Groups).as("groupSlug"),
    knex.ref("orgId").withSchema(TableName.Groups).as("groupOrgId"),
    knex.ref("slug").withSchema(TableName.Role).as("roleSlug"),
    knex.ref("name").withSchema(TableName.Role).as("roleName"),
    knex.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
    knex.ref("role").withSchema(TableName.MembershipRole).as("membershipRole"),
    knex.ref("temporaryMode").withSchema(TableName.MembershipRole).as("membershipRoleTemporaryMode"),
    knex.ref("isTemporary").withSchema(TableName.MembershipRole).as("membershipRoleIsTemporary"),
    knex.ref("temporaryRange").withSchema(TableName.MembershipRole).as("membershipRoleTemporaryRange"),
    knex
      .ref("temporaryAccessStartTime")
      .withSchema(TableName.MembershipRole)
      .as("membershipRoleTemporaryAccessStartTime"),
    knex.ref("temporaryAccessEndTime").withSchema(TableName.MembershipRole).as("membershipRoleTemporaryAccessEndTime"),
    knex.ref("createdAt").withSchema(TableName.MembershipRole).as("membershipRoleCreatedAt"),
    knex.ref("updatedAt").withSchema(TableName.MembershipRole).as("membershipRoleUpdatedAt")
  );

const toRoleView = (row: TGroupMembershipRow): TGroupMembershipRoleView => ({
  id: row.membershipRoleId,
  role: row.membershipRole,
  customRoleSlug: row.roleSlug,
  customRoleName: row.roleName,
  isTemporary: row.membershipRoleIsTemporary,
  temporaryMode: row.membershipRoleTemporaryMode,
  temporaryRange: row.membershipRoleTemporaryRange,
  temporaryAccessStartTime: row.membershipRoleTemporaryAccessStartTime,
  temporaryAccessEndTime: row.membershipRoleTemporaryAccessEndTime,
  createdAt: row.membershipRoleCreatedAt,
  updatedAt: row.membershipRoleUpdatedAt
});

// Keeps the order the rows came in, so the query's ordering is the listing's.
const foldRows = (rows: TGroupMembershipRow[]): TGroupMembershipView[] => {
  const byId = new Map<string, TGroupMembershipView>();
  rows.forEach((row) => {
    let view = byId.get(row.id);
    if (!view) {
      view = {
        id: row.id,
        groupId: row.groupId,
        isActive: row.isActive,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        group: {
          id: row.groupId,
          name: row.groupName,
          slug: row.groupSlug,
          ...(row.groupOrgId != null && { orgId: row.groupOrgId })
        },
        roles: []
      };
      byId.set(row.id, view);
    }
    if (!view.roles.some((role) => role.id === row.membershipRoleId)) view.roles.push(toRoleView(row));
  });
  return [...byId.values()];
};

export class GroupMembershipReadStore implements TGroupMembershipReadStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findGroupMembership(
    scope: TGroupMembershipScope,
    groupId: string,
    options?: TReadOptions
  ): Promise<TGroupMembershipView | null> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await selectView(
        joinedGroupMemberships(knex, scope).where(`${TableName.Membership}.actorGroupId`, groupId),
        knex
      )) as TGroupMembershipRow[];
      return foldRows(rows)[0] ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find group membership" });
    }
  }

  async listGroupMemberships(
    scope: TGroupMembershipScope,
    filter: TGroupMembershipFilter,
    options?: TReadOptions
  ): Promise<{ memberships: TGroupMembershipView[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      const filtered = joinedGroupMemberships(knex, scope);
      if (filter.search) {
        void filtered.whereILike(`${TableName.Groups}.name`, `%${sanitizeSqlLikeString(filter.search)}%`);
      }
      const { roles } = filter;
      if (roles?.length) {
        void filtered.where((qb) => {
          void qb.whereIn(`${TableName.Role}.slug`, roles).orWhereIn(`${TableName.MembershipRole}.role`, roles);
        });
      }

      const [countRow] = (await filtered.clone().countDistinct(`${TableName.Membership}.id as count`)) as [
        { count: string | number }?
      ];
      const totalCount = Number(countRow?.count ?? 0);

      const dir = filter.orderDirection === OrderByDirection.DESC ? "DESC" : "ASC";
      const pageGroupBy = [`${TableName.Membership}.id`, `${TableName.Groups}.name`];
      let pageOrderBy: string;
      let rowOrderBy: string;
      switch (filter.orderBy) {
        case GroupMembershipOrderBy.Slug:
          pageGroupBy.push(`${TableName.Groups}.slug`);
          pageOrderBy = `LOWER("${TableName.Groups}"."slug") ${dir}`;
          rowOrderBy = pageOrderBy;
          break;
        case GroupMembershipOrderBy.Role:
          pageOrderBy = `MIN(LOWER(COALESCE("${TableName.Role}"."slug", "${TableName.MembershipRole}"."role"))) ${dir}`;
          rowOrderBy = `LOWER(COALESCE("${TableName.Role}"."slug", "${TableName.MembershipRole}"."role")) ${dir}`;
          break;
        default:
          pageOrderBy = `LOWER("${TableName.Groups}"."name") ${dir}`;
          rowOrderBy = pageOrderBy;
      }

      const pageIds = filtered
        .clone()
        .clearSelect()
        .select(`${TableName.Membership}.id`)
        .groupBy(...pageGroupBy)
        .orderByRaw(pageOrderBy)
        .orderBy(`${TableName.Membership}.id`, "asc");
      if (filter.limit) void pageIds.limit(filter.limit);
      if (filter.offset) void pageIds.offset(filter.offset);

      const rows = (await selectView(
        joinedGroupMemberships(knex, scope)
          .whereIn(`${TableName.Membership}.id`, pageIds)
          .orderByRaw(rowOrderBy)
          .orderBy(`${TableName.Membership}.id`, "asc"),
        knex
      )) as TGroupMembershipRow[];
      return { memberships: foldRows(rows), totalCount };
    } catch (error) {
      throw new DatabaseError({ error, name: "List group memberships" });
    }
  }
}
