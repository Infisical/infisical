import { Knex } from "knex";

import {
  AccessScope,
  OrgMembershipStatus,
  RESOURCE_SCOPE,
  TableName,
  TMembershipRoles,
  TMemberships
} from "@app/db/schemas";
import { Actor, TActorKind, TPrincipalActor } from "@app/domains/lib/actor-context";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { OrderByDirection } from "@app/lib/types";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { Group, TGroupRecord } from "../models/group";
import { Membership, TMembershipScope } from "../models/membership";
import { TRoleAssignmentRecord } from "../models/role-assignment";
import {
  GroupMembershipOrderBy,
  TAdminCountScope,
  TDueInvitation,
  TEffectiveOrgMembership,
  TGroupMembershipFilter,
  TGroupMembershipRoleView,
  TGroupMembershipScope,
  TGroupMembershipView,
  TIdentityMembershipDetail,
  TIdentityMembershipScopeQuery,
  TIdentityOrgLogin,
  TMembershipStore,
  TOrgActors,
  TOwnOrgMembershipState,
  TPrincipalReach,
  TPrincipalScope,
  TProjectResourceActors,
  TReachableProjectsPage,
  TOrgRoleAssignee,
  TReachingOrgMembership,
  TRoleHolderRule,
  TUserOrgMembership
} from "../services/dependencies";
import { GROUP_MEMBER_TABLES, MEMBERSHIP_ACTOR_COLUMNS } from "./actor-columns";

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

const actorColumns = (actor: TPrincipalActor) => ({
  actorColumn: MEMBERSHIP_ACTOR_COLUMNS[actor.type],
  groupTable: GROUP_MEMBER_TABLES[actor.type].table,
  groupActorColumn: GROUP_MEMBER_TABLES[actor.type].actorColumn
});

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

const selectGroupView = (query: Knex.QueryBuilder, knex: Knex) =>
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

const toGroupRoleView = (row: TGroupMembershipRow): TGroupMembershipRoleView => ({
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

const foldGroupRows = (rows: TGroupMembershipRow[]): TGroupMembershipView[] => {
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
    if (!view.roles.some((role) => role.id === row.membershipRoleId)) view.roles.push(toGroupRoleView(row));
  });
  return [...byId.values()];
};

const scopeFilter = (knex: Knex, scope: TMembershipScope) => {
  const query = knex(TableName.Membership)
    .where(`${TableName.Membership}.scope`, scope.scope)
    .where(`${TableName.Membership}.scopeOrgId`, scope.orgId);
  if (scope.scope === AccessScope.Project || scope.scope === RESOURCE_SCOPE) {
    void query.where(`${TableName.Membership}.scopeProjectId`, scope.projectId);
  }
  if (scope.scope === RESOURCE_SCOPE) {
    void query
      .where(`${TableName.Membership}.scopeResourceType`, scope.resourceType)
      .where(`${TableName.Membership}.scopeResourceId`, scope.resourceId);
  }
  return query;
};

type TIdentityMembershipAssignmentRow = {
  id: string;
  membershipId: string;
  role: string;
  customRoleId: string | null;
  isTemporary: boolean;
  temporaryMode: string | null;
  temporaryRange: string | null;
  temporaryAccessStartTime: Date | null;
  temporaryAccessEndTime: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type TCustomRoleRow = { id: string; slug: string; name: string; description: string | null; permissions: unknown };

const toRoleRow = (membershipId: string, role: TRoleAssignmentRecord) => ({
  id: role.id,
  membershipId,
  role: role.role,
  customRoleId: role.customRoleId ?? null,
  isTemporary: Boolean(role.isTemporary),
  temporaryMode: role.temporaryMode ?? null,
  temporaryRange: role.temporaryRange ?? null,
  temporaryAccessStartTime: role.temporaryAccessStartTime ?? null,
  temporaryAccessEndTime: role.temporaryAccessEndTime ?? null
});

export class MembershipStore implements TMembershipStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByActors(scope: TMembershipScope, actors: Actor[], options?: TReadOptions): Promise<Membership[]> {
    if (!actors.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await scopeFilter(knex, scope)
        .where((qb) => {
          actors.forEach((actor) => {
            void qb.orWhere(`${TableName.Membership}.${MembershipStore.actorColumn(actor.type)}`, actor.id);
          });
        })
        .select(`${TableName.Membership}.*`)
        .orderBy(`${TableName.Membership}.id`)) as TMemberships[];
      return await MembershipStore.withRoles(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find memberships by actors" });
    }
  }

  async findDirectInProject(
    { orgId, projectId, actor }: { orgId: string; projectId: string; actor: Actor },
    options?: TReadOptions
  ): Promise<Membership[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.Membership)
        .where({ scopeOrgId: orgId, scopeProjectId: projectId, [MembershipStore.actorColumn(actor.type)]: actor.id })
        .select("*")
        .orderBy("id")) as TMemberships[];
      return await MembershipStore.withRoles(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find direct memberships in project" });
    }
  }

  async findById(id: string, options?: TReadOptions): Promise<Membership | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(TableName.Membership).where("id", id).select("*").first()) as TMemberships | undefined;
      if (!row) return null;
      const [membership] = await MembershipStore.withRoles(knex, [row]);
      return membership;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find membership by id" });
    }
  }

  async findByIds(
    scope: TMembershipScope,
    ids: string[],
    { actorType }: { actorType?: Actor["type"] } = {},
    options?: TReadOptions
  ): Promise<Membership[]> {
    if (!ids.length) return [];
    try {
      const knex = this.connection.reader(options);
      const query = scopeFilter(knex, scope)
        .where(inList(knex, `${TableName.Membership}.id`, ids, "uuid"))
        .select(`${TableName.Membership}.*`)
        .orderBy(`${TableName.Membership}.id`);
      if (actorType) void query.whereNotNull(`${TableName.Membership}.${MembershipStore.actorColumn(actorType)}`);
      const rows = (await query) as TMemberships[];
      return await MembershipStore.withRoles(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find memberships by ids" });
    }
  }

  async listByScope(
    scope: TMembershipScope,
    { actorType }: { actorType?: Actor["type"] },
    options?: TReadOptions
  ): Promise<Membership[]> {
    try {
      const knex = this.connection.reader(options);
      const query = scopeFilter(knex, scope).select(`${TableName.Membership}.*`).orderBy(`${TableName.Membership}.id`);
      if (actorType) void query.whereNotNull(`${TableName.Membership}.${MembershipStore.actorColumn(actorType)}`);
      const rows = (await query) as TMemberships[];
      return await MembershipStore.withRoles(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List memberships by scope" });
    }
  }

  async insert(membership: Membership): Promise<void> {
    const { roles, ...row } = membership.toJSON();
    try {
      const knex = this.connection.writer();
      await knex(TableName.Membership).insert(row);
      if (roles.length) await knex(TableName.MembershipRole).insert(roles.map((role) => toRoleRow(row.id, role)));
    } catch (error) {
      throw new DatabaseError({ error, name: "Insert membership" });
    }
  }

  async save(membership: Membership): Promise<Membership> {
    const { roles, ...row } = membership.toJSON();
    try {
      const knex = this.connection.writer();
      const [saved] = (await knex(TableName.Membership)
        .where("id", row.id)
        .update({ isActive: row.isActive, status: row.status ?? null })
        .returning("*")) as TMemberships[];
      if (membership.hasRoleChanges) {
        await knex(TableName.MembershipRole).where("membershipId", row.id).delete();
        if (roles.length) await knex(TableName.MembershipRole).insert(roles.map((role) => toRoleRow(row.id, role)));
      }
      const [withRoles] = await MembershipStore.withRoles(knex, [saved]);
      return withRoles;
    } catch (error) {
      throw new DatabaseError({ error, name: "Save membership" });
    }
  }

  async deleteByIds(ids: string[]): Promise<void> {
    if (!ids.length) return;
    try {
      const knex = this.connection.writer();
      // membership_roles cascade. Deleting them first would lock children before parents, the reverse of save(),
      // and deadlock against a concurrent role edit.
      await knex(TableName.Membership)
        .where(inList(knex, "id", ids, "uuid"))
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete memberships" });
    }
  }

  async deleteProjectMembershipsInOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<Membership[]> {
    if (!orgIds.length || (!userIds.length && !identityIds.length)) return [];
    try {
      const knex = this.connection.writer();
      const rows = (await knex(TableName.Membership)
        .where("scope", AccessScope.Project)
        .whereIn("scopeOrgId", orgIds)
        .where((qb) => {
          if (userIds.length) void qb.orWhereIn("actorUserId", userIds);
          if (identityIds.length) void qb.orWhereIn("actorIdentityId", identityIds);
        })
        .select("*")
        .orderBy("id")) as TMemberships[];
      const memberships = await MembershipStore.withRoles(knex, rows);
      await this.deleteByIds(rows.map((row) => row.id));
      return memberships;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete project memberships in orgs" });
    }
  }

  async deleteResourceMembershipsInOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<Membership[]> {
    if (!orgIds.length || (!userIds.length && !identityIds.length)) return [];
    try {
      const knex = this.connection.writer();
      const rows = (await knex(TableName.Membership)
        .where("scope", RESOURCE_SCOPE)
        .where(inList(knex, "scopeOrgId", orgIds, "uuid"))
        .where((qb) => {
          if (userIds.length) void qb.orWhereIn("actorUserId", userIds);
          if (identityIds.length) void qb.orWhereIn("actorIdentityId", identityIds);
        })
        .select("*")
        .orderBy("id")) as TMemberships[];
      const memberships = await MembershipStore.withRoles(knex, rows);
      await this.deleteByIds(rows.map((row) => row.id));
      return memberships;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete resource memberships in orgs" });
    }
  }

  async deleteResourceMembershipsInProjects({
    projectIds,
    userIds = [],
    identityIds = [],
    groupIds = []
  }: TProjectResourceActors): Promise<Membership[]> {
    if (!projectIds.length || (!userIds.length && !identityIds.length && !groupIds.length)) return [];
    try {
      const knex = this.connection.writer();
      const rows = (await knex(TableName.Membership)
        .where("scope", RESOURCE_SCOPE)
        .where(inList(knex, "scopeProjectId", projectIds, "text"))
        .where((qb) => {
          if (userIds.length) void qb.orWhereIn("actorUserId", userIds);
          if (identityIds.length) void qb.orWhereIn("actorIdentityId", identityIds);
          if (groupIds.length) void qb.orWhereIn("actorGroupId", groupIds);
        })
        .select("*")
        .orderBy("id")) as TMemberships[];
      const memberships = await MembershipStore.withRoles(knex, rows);
      await this.deleteByIds(rows.map((row) => row.id));
      return memberships;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete resource memberships in projects" });
    }
  }

  async lockUserProjectMemberships({ projectId, userId }: { projectId: string; userId: string }): Promise<boolean> {
    try {
      const knex = this.connection.writer();
      const userGroups = () => knex(TableName.UserGroupMembership).where("userId", userId).select("groupId");
      const locked = (await knex(TableName.Membership)
        .where("scope", AccessScope.Project)
        .where("scopeProjectId", projectId)
        .where((qb) => {
          void qb.where("actorUserId", userId).orWhereIn("actorGroupId", userGroups());
        })
        .orderBy("id")
        .select("id")
        .forUpdate()) as { id: string }[];
      if (!locked.length) return false;
      // The group subquery read the snapshot from before the lock wait, so it still counts a group the user left
      // while we waited. A new statement sees that removal.
      const stillReaches = (await knex(TableName.Membership)
        .where(
          inList(
            knex,
            "id",
            locked.map(({ id }) => id),
            "uuid"
          )
        )
        .where((qb) => {
          void qb.where("actorUserId", userId).orWhereIn("actorGroupId", userGroups());
        })
        .first("id")) as { id: string } | undefined;
      return Boolean(stillReaches);
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock user project memberships" });
    }
  }

  async lockByIds(ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    try {
      const knex = this.connection.writer();
      const rows = (await knex(TableName.Membership)
        .where(inList(knex, "id", ids, "uuid"))
        .orderBy("id")
        .select("id")
        .forUpdate()) as { id: string }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock memberships by id" });
    }
  }

  async countLiveRoleHolders(
    {
      scope,
      role,
      holders,
      excludeMembershipIds = [],
      onlyMembershipIds
    }: {
      scope: TAdminCountScope;
      role: string;
      holders: TRoleHolderRule;
      excludeMembershipIds?: string[];
      onlyMembershipIds?: string[];
    },
    options?: TReadOptions
  ): Promise<number> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Membership)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .where(`${TableName.Membership}.isActive`, true)
        .where(`${TableName.MembershipRole}.role`, role);
      if (scope.scope === "org") {
        void query
          .where(`${TableName.Membership}.scope`, AccessScope.Organization)
          .where(`${TableName.Membership}.scopeOrgId`, scope.orgId);
      } else if (scope.scope === "project") {
        void query
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(`${TableName.Membership}.scopeProjectId`, scope.projectId);
      } else {
        void query
          .where(`${TableName.Membership}.scope`, RESOURCE_SCOPE)
          .where(`${TableName.Membership}.scopeProjectId`, scope.projectId)
          .where(`${TableName.Membership}.scopeResourceType`, scope.resourceType)
          .where(`${TableName.Membership}.scopeResourceId`, scope.resourceId);
      }
      if (holders.usersOnly) void query.whereNotNull(`${TableName.Membership}.actorUserId`);
      if (holders.countsUnexpiredTemporary) {
        void query.where((qb) => {
          void qb
            .where(`${TableName.MembershipRole}.isTemporary`, false)
            .orWhere(`${TableName.MembershipRole}.temporaryAccessEndTime`, ">", new Date());
        });
      } else {
        void query.where(`${TableName.MembershipRole}.isTemporary`, false);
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

  async findActorsWithActiveOrgAccess(
    { orgId, userIds, identityIds }: { orgId: string; userIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }> {
    try {
      const knex = this.connection.reader(options);
      return {
        userIds: await MembershipStore.activeOrgActors(knex, orgId, userIds, "actorUserId", "user"),
        identityIds: await MembershipStore.activeOrgActors(knex, orgId, identityIds, "actorIdentityId", "identity")
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find actors with active org access" });
    }
  }

  async listIdentitiesWithActiveOrgAccess(orgId: string, options?: TReadOptions): Promise<Set<string>> {
    try {
      const knex = this.connection.reader(options);
      const orgRows = () =>
        knex(TableName.Membership)
          .where(`${TableName.Membership}.scope`, AccessScope.Organization)
          .where(`${TableName.Membership}.scopeOrgId`, orgId);
      const [direct, viaGroup] = await Promise.all([
        orgRows()
          .whereNotNull(`${TableName.Membership}.actorIdentityId`)
          .select(
            knex.ref("actorIdentityId").withSchema(TableName.Membership).as("actorId"),
            knex.ref("isActive").withSchema(TableName.Membership)
          ) as Promise<{ actorId: string; isActive: boolean }[]>,
        orgRows()
          .join(
            TableName.IdentityGroupMembership,
            `${TableName.IdentityGroupMembership}.groupId`,
            `${TableName.Membership}.actorGroupId`
          )
          .where(`${TableName.Membership}.isActive`, true)
          .distinct(knex.ref("identityId").withSchema(TableName.IdentityGroupMembership).as("actorId")) as Promise<
          { actorId: string }[]
        >
      ]);
      return Membership.activeAccess(
        direct.map((row): [string, boolean] => [row.actorId, row.isActive]),
        viaGroup.map((row) => row.actorId)
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "List identities with active org access" });
    }
  }

  async listDirectIdentityIds(
    scope: TMembershipScope,
    { identityIds }: { identityIds?: string[] },
    options?: TReadOptions
  ): Promise<Set<string>> {
    if (identityIds && !identityIds.length) return new Set();
    try {
      const knex = this.connection.reader(options);
      const query = scopeFilter(knex, scope)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .distinct(`${TableName.Membership}.actorIdentityId`);
      if (identityIds) void query.where(inList(knex, `${TableName.Membership}.actorIdentityId`, identityIds, "uuid"));
      const rows = (await query) as { actorIdentityId: string }[];
      return new Set(rows.map((row) => row.actorIdentityId));
    } catch (error) {
      throw new DatabaseError({ error, name: "List direct identity ids" });
    }
  }

  async countIdentitiesInProjects(projectIds: string[], options?: TReadOptions): Promise<number> {
    if (!projectIds.length) return 0;
    try {
      const knex = this.connection.reader(options);
      const identityId = knex.raw(`coalesce(??, ??)`, [
        `${TableName.Membership}.actorIdentityId`,
        `${TableName.IdentityGroupMembership}.identityId`
      ]);
      const [row] = (await knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.isActive`, true)
        .where(inList(knex, `${TableName.Membership}.scopeProjectId`, projectIds, "text"))
        .leftJoin(
          TableName.IdentityGroupMembership,
          `${TableName.IdentityGroupMembership}.groupId`,
          `${TableName.Membership}.actorGroupId`
        )
        .whereRaw(`? is not null`, [identityId])
        .select(knex.raw(`count(distinct ?) as count`, [identityId]))) as { count?: string | number }[];
      return toCount(row?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count identities in projects" });
    }
  }

  async listScopeIdentityMemberships(
    { orgId, includeOrgScope, projectIds = [], identityId }: TIdentityMembershipScopeQuery,
    options?: TReadOptions
  ): Promise<TIdentityMembershipDetail[]> {
    if (!includeOrgScope && projectIds !== "all" && !projectIds.length) return [];
    if (identityId !== undefined && !isUuidV4(identityId)) return [];
    try {
      const knex = this.connection.reader(options);
      const base = knex(TableName.Membership)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .where((qb) => {
          if (includeOrgScope) void qb.orWhere(`${TableName.Membership}.scope`, AccessScope.Organization);
          if (projectIds === "all") {
            void qb.orWhere(`${TableName.Membership}.scope`, AccessScope.Project);
          } else if (projectIds.length) {
            void qb.orWhere(
              (project) =>
                void project
                  .where(`${TableName.Membership}.scope`, AccessScope.Project)
                  .where(inList(knex, `${TableName.Membership}.scopeProjectId`, projectIds, "text"))
            );
          }
        });
      if (identityId) void base.where(`${TableName.Membership}.actorIdentityId`, identityId);
      return await MembershipStore.identityMembershipDetails(knex, base);
    } catch (error) {
      throw new DatabaseError({ error, name: "List scope identity memberships" });
    }
  }

  async listIdentityOrgLogins(
    { orgIds, identityIds }: { orgIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<TIdentityOrgLogin[]> {
    if (!orgIds.length || !identityIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(inList(knex, `${TableName.Membership}.scopeOrgId`, orgIds, "uuid"))
        .where(inList(knex, `${TableName.Membership}.actorIdentityId`, identityIds, "uuid"))
        .whereNotNull(`${TableName.Membership}.lastLoginTime`)
        .select(
          knex.ref("actorIdentityId").withSchema(TableName.Membership).as("identityId"),
          knex.ref("scopeOrgId").withSchema(TableName.Membership).as("orgId"),
          knex.ref("lastLoginTime").withSchema(TableName.Membership),
          knex.ref("lastLoginAuthMethod").withSchema(TableName.Membership)
        )) as TIdentityOrgLogin[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List identity org logins" });
    }
  }

  async findUsersWithActiveOrgMembership(
    { orgId, userIds }: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<Set<string>> {
    try {
      return await MembershipStore.activeOrgActors(
        this.connection.reader(options),
        orgId,
        userIds,
        "actorUserId",
        "user",
        {
          acceptedOrUnset: true
        }
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "Find users with active org membership" });
    }
  }

  async findActorsWithOrgAccess(
    { orgId, userIds, identityIds }: { orgId: string; userIds: string[]; identityIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }> {
    try {
      const knex = this.connection.reader(options);
      return {
        userIds: await MembershipStore.reachingOrgActors(knex, orgId, userIds, "actorUserId", "user"),
        identityIds: await MembershipStore.reachingOrgActors(knex, orgId, identityIds, "actorIdentityId", "identity")
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find actors with org access" });
    }
  }

  // Declared read of `projects` (orgId, type, deleteAfter, name). The page is cut in SQL because an org can hold more
  // projects than a query can bind.
  async pageReachableProjects(
    { actor, orgIds, type, limit, offset = 0 }: TReachableProjectsPage,
    options?: TReadOptions
  ): Promise<{ projectIds: string[]; totalCount: number }> {
    if (!orgIds.length) return { projectIds: [], totalCount: 0 };
    try {
      const knex = this.connection.reader(options);
      const { actorColumn, groupTable, groupActorColumn } = actorColumns(actor);
      const reachable = knex(TableName.Membership)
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
        .select(`${TableName.Membership}.scopeProjectId`);
      const matching = () => {
        const query = knex(TableName.Project)
          .where(inList(knex, `${TableName.Project}.orgId`, orgIds, "uuid"))
          .whereNull(`${TableName.Project}.deleteAfter`)
          .whereIn(`${TableName.Project}.id`, reachable);
        if (type) void query.where(`${TableName.Project}.type`, type);
        return query;
      };
      const page = matching()
        .select(`${TableName.Project}.id`, knex.raw(`count(*) over () as "totalCount"`))
        .orderByRaw("lower(??) asc", [`${TableName.Project}.name`])
        .orderBy(`${TableName.Project}.id`, "asc");
      if (offset) void page.offset(offset);
      if (limit !== undefined) void page.limit(limit);
      const rows = (await page) as { id: string; totalCount: string }[];
      if (rows.length) return { projectIds: rows.map(({ id }) => id), totalCount: toCount(rows[0].totalCount) };
      // A page past the end carries no count, so count separately.
      if (!offset) return { projectIds: [], totalCount: 0 };
      const counted = (await matching().count("* as count").first()) as { count?: string | number } | undefined;
      return { projectIds: [], totalCount: toCount(counted?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "Page reachable projects" });
    }
  }

  async findEffectiveOrgMembership(
    { actor, orgId, anyStatus = false }: { actor: TPrincipalActor; orgId: string; anyStatus?: boolean },
    options?: TReadOptions
  ): Promise<TEffectiveOrgMembership | null> {
    // A malformed id from a path parameter would fail the uuid cast; no membership can match it.
    if (!isUuidV4(actor.id) || !isUuidV4(orgId)) return null;
    try {
      const knex = this.connection.reader(options);
      const { actorColumn, groupTable, groupActorColumn } = actorColumns(actor);
      const query = knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .where((qb) => {
          void qb
            .where(`${TableName.Membership}.${actorColumn}`, actor.id)
            .orWhereIn(
              `${TableName.Membership}.actorGroupId`,
              knex(groupTable).where(`${groupTable}.${groupActorColumn}`, actor.id).select(`${groupTable}.groupId`)
            );
        });
      if (!anyStatus) {
        void query.where((qb) => {
          void qb
            .where(`${TableName.Membership}.status`, OrgMembershipStatus.Accepted)
            .orWhereNull(`${TableName.Membership}.status`);
        });
      }
      // The actor's own row decides, even when inactive; a group's row only stands in when there is none.
      const row = (await query
        .orderByRaw(`(?? = ?) desc nulls last`, [`${TableName.Membership}.${actorColumn}`, actor.id])
        .select(`${TableName.Membership}.id`, `${TableName.Membership}.isActive`, `${TableName.Membership}.status`)
        .first()) as TEffectiveOrgMembership | undefined;
      return row ? { id: row.id, isActive: row.isActive, status: row.status ?? null } : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find effective org membership" });
    }
  }

  async listUserOrgMemberships(userId: string, options?: TReadOptions): Promise<TUserOrgMembership[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.Membership)
        .where({ actorUserId: userId, scope: AccessScope.Organization })
        .select("scopeOrgId", "status", "isActive", "lastLoginAuthMethod", "updatedAt")) as Pick<
        TMemberships,
        "scopeOrgId" | "status" | "isActive" | "lastLoginAuthMethod" | "updatedAt"
      >[];
      return rows.map((row) => ({
        orgId: row.scopeOrgId,
        status: row.status ?? null,
        isActive: row.isActive,
        lastLoginAuthMethod: row.lastLoginAuthMethod ?? null,
        updatedAt: row.updatedAt
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "List user org memberships" });
    }
  }

  async findOrgMembershipsReaching(
    { actor, orgIds }: { actor: TPrincipalActor; orgIds: string[] },
    options?: TReadOptions
  ): Promise<Membership[]> {
    if (!orgIds.length) return [];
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
        .select(`${TableName.Membership}.*`)) as TMemberships[];
      return await MembershipStore.withRoles(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find org memberships reaching actor" });
    }
  }

  async listOrgMembershipsReaching(actor: TPrincipalActor, options?: TReadOptions): Promise<TReachingOrgMembership[]> {
    try {
      const knex = this.connection.reader(options);
      const { actorColumn, groupTable, groupActorColumn } = actorColumns(actor);
      const rows = (await knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where((qb) => {
          void qb
            .where(`${TableName.Membership}.${actorColumn}`, actor.id)
            .orWhereIn(
              `${TableName.Membership}.actorGroupId`,
              knex(groupTable).where(`${groupTable}.${groupActorColumn}`, actor.id).select(`${groupTable}.groupId`)
            );
        })
        .select("id", "scopeOrgId", "actorGroupId", "status", "isActive", "createdAt")) as Pick<
        TMemberships,
        "id" | "scopeOrgId" | "actorGroupId" | "status" | "isActive" | "createdAt"
      >[];
      if (!rows.length) return [];
      const roleRows = (await knex(TableName.MembershipRole)
        .where(
          inList(
            knex,
            "membershipId",
            rows.map((row) => row.id),
            "uuid"
          )
        )
        .orderBy("id")
        .select("membershipId", "role")) as Pick<TMembershipRoles, "membershipId" | "role">[];
      const rolesByMembership = new Map<string, string[]>();
      roleRows.forEach(({ membershipId, role }) => {
        rolesByMembership.set(membershipId, [...(rolesByMembership.get(membershipId) ?? []), role]);
      });
      return rows.map((row) => ({
        orgId: row.scopeOrgId,
        viaGroupId: row.actorGroupId ?? null,
        status: row.status ?? null,
        isActive: row.isActive,
        createdAt: row.createdAt,
        roles: rolesByMembership.get(row.id) ?? []
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "List org memberships reaching actor" });
    }
  }

  async pageSignInUserIds(
    {
      orgIds,
      excludeUserId,
      afterUserId,
      limit
    }: { orgIds: string[]; excludeUserId: string; afterUserId?: string; limit: number },
    options?: TReadOptions
  ): Promise<string[]> {
    if (!orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const signInRows = (query: Knex.QueryBuilder) =>
        query
          .where(`${TableName.Membership}.scope`, AccessScope.Organization)
          .where(inList(knex, `${TableName.Membership}.scopeOrgId`, orgIds, "uuid"))
          .where(`${TableName.Membership}.isActive`, true)
          .where((qb) => {
            void qb
              .whereNull(`${TableName.Membership}.status`)
              .orWhereNot(`${TableName.Membership}.status`, OrgMembershipStatus.Invited);
          });
      const direct = signInRows(knex(TableName.Membership))
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .whereNot(`${TableName.Membership}.actorUserId`, excludeUserId)
        .select(knex.ref("actorUserId").withSchema(TableName.Membership).as("userId"));
      const viaGroup = signInRows(knex(TableName.Membership))
        .join(
          TableName.UserGroupMembership,
          `${TableName.UserGroupMembership}.groupId`,
          `${TableName.Membership}.actorGroupId`
        )
        .whereNot(`${TableName.UserGroupMembership}.userId`, excludeUserId)
        .select(knex.ref("userId").withSchema(TableName.UserGroupMembership).as("userId"));
      const query = knex
        .select("signIn.userId")
        .from(knex.raw("(? union ?) as ??", [direct, viaGroup, "signIn"]))
        .orderBy("signIn.userId")
        .limit(limit);
      if (afterUserId) void query.where("signIn.userId", ">", afterUserId);
      const rows = (await query) as { userId: string }[];
      return rows.map((row) => row.userId);
    } catch (error) {
      throw new DatabaseError({ error, name: "Page sign-in user ids" });
    }
  }

  async listOrgsWhereUserIsLastRoleHolder(
    { userId, role }: { userId: string; role: string },
    options?: TReadOptions
  ): Promise<string[]> {
    try {
      const knex = this.connection.reader(options);
      const permanentHolders = (query: Knex.QueryBuilder, alias: string) =>
        query
          .join(`${TableName.MembershipRole} as ${alias}Role`, `${alias}Role.membershipId`, `${alias}.id`)
          .whereNotNull(`${alias}.actorUserId`)
          .where(`${alias}.isActive`, true)
          .where(`${alias}Role.role`, role)
          .where(`${alias}Role.isTemporary`, false)
          .where(`${alias}.scope`, AccessScope.Organization);
      const rows = (await permanentHolders(knex(`${TableName.Membership} as own`), "own")
        .where("own.actorUserId", userId)
        .where((qb) => {
          void qb.whereNull("own.status").orWhereNot("own.status", OrgMembershipStatus.Invited);
        })
        .whereNotExists((qb) => {
          void permanentHolders(qb.select(knex.raw("1")).from(`${TableName.Membership} as other`), "other")
            .where("other.scopeOrgId", knex.ref("own.scopeOrgId"))
            .whereNot("other.id", knex.ref("own.id"));
        })
        .distinct("own.scopeOrgId")) as { scopeOrgId: string }[];
      return rows.map((row) => row.scopeOrgId);
    } catch (error) {
      throw new DatabaseError({ error, name: "List orgs where user is last role holder" });
    }
  }

  async listUserRoleAssignmentsInOrgs(
    { orgIds, role }: { orgIds: string[]; role: string },
    options?: TReadOptions
  ): Promise<TOrgRoleAssignee[]> {
    if (!orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Membership)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(inList(knex, `${TableName.Membership}.scopeOrgId`, orgIds, "uuid"))
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .whereNotNull(`${TableName.Membership}.status`)
        .whereNot(`${TableName.Membership}.status`, OrgMembershipStatus.Invited)
        .where(`${TableName.MembershipRole}.role`, role)
        .select(
          knex.ref("scopeOrgId").withSchema(TableName.Membership).as("orgId"),
          knex.ref("actorUserId").withSchema(TableName.Membership).as("userId")
        )) as TOrgRoleAssignee[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List user role assignments in orgs" });
    }
  }

  async listUserMemberIdsHoldingRole({ orgId }: { orgId: string }, options?: TReadOptions): Promise<string[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .whereExists(
          knex(TableName.MembershipRole)
            .whereRaw("?? = ??", [`${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`])
            .select(knex.raw("1"))
        )
        .select(`${TableName.Membership}.actorUserId`)) as { actorUserId: string }[];
      return rows.map((row) => row.actorUserId);
    } catch (error) {
      throw new DatabaseError({ error, name: "List user member ids holding a role" });
    }
  }

  async countAcceptedUserMembers(orgId: string, options?: TReadOptions): Promise<number> {
    try {
      const row = (await MembershipStore.acceptedUserMembers(this.connection.reader(options), orgId)
        .count("*", { as: "count" })
        .first()) as { count?: string | number } | undefined;
      return toCount(row?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count accepted user members" });
    }
  }

  async pageAcceptedUserMemberIds(
    { orgId, afterUserId, limit }: { orgId: string; afterUserId?: string; limit: number },
    options?: TReadOptions
  ): Promise<string[]> {
    try {
      const query = MembershipStore.acceptedUserMembers(this.connection.reader(options), orgId)
        .orderBy("actorUserId")
        .limit(limit)
        .select("actorUserId");
      if (afterUserId) void query.where("actorUserId", ">", afterUserId);
      const rows = (await query) as { actorUserId: string }[];
      return rows.map((row) => row.actorUserId);
    } catch (error) {
      throw new DatabaseError({ error, name: "Page accepted user member ids" });
    }
  }

  async countAcceptedUserOrgs(
    { userId, orgIds }: { userId: string; orgIds: string[] },
    options?: TReadOptions
  ): Promise<number> {
    if (!orgIds.length) return 0;
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(TableName.Membership)
        .where({
          actorUserId: userId,
          scope: AccessScope.Organization,
          status: OrgMembershipStatus.Accepted,
          isActive: true
        })
        .where(inList(knex, "scopeOrgId", orgIds, "uuid"))
        .countDistinct("scopeOrgId as count")
        .first()) as { count?: string | number } | undefined;
      return toCount(row?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count accepted user orgs" });
    }
  }

  async findPrincipalsInScopes(scopes: TPrincipalScope[], options?: TReadOptions): Promise<TPrincipalReach[]> {
    const unique = (ids: (string | null)[]) => [...new Set(ids.filter((id): id is string => Boolean(id)))];
    const orgIds = unique(scopes.map((scope) => scope.orgId));
    const projectIds = unique(scopes.map((scope) => scope.projectId));
    const userIds = unique(scopes.flatMap((scope) => scope.userIds));
    const groupIds = unique(scopes.flatMap((scope) => scope.groupIds));
    const key = (...parts: string[]) => parts.join(":");
    try {
      const knex = this.connection.reader(options);
      const usersInOrgs = new Set<string>();
      const usersInProjects = new Set<string>();
      const groupsInProjects = new Set<string>();
      const groupOrgs = new Map<string, string>();

      if (userIds.length) {
        const orgRows = (await knex(TableName.Membership)
          .where(`${TableName.Membership}.scope`, AccessScope.Organization)
          .where(`${TableName.Membership}.isActive`, true)
          .where(`${TableName.Membership}.status`, OrgMembershipStatus.Accepted)
          .where(inList(knex, `${TableName.Membership}.scopeOrgId`, orgIds, "uuid"))
          .where(inList(knex, `${TableName.Membership}.actorUserId`, userIds, "uuid"))
          .distinct("scopeOrgId", "actorUserId")) as { scopeOrgId: string; actorUserId: string }[];
        orgRows.forEach((row) => usersInOrgs.add(key(row.scopeOrgId, row.actorUserId)));
      }

      if (userIds.length && projectIds.length) {
        const directRows = (await knex(TableName.Membership)
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(inList(knex, `${TableName.Membership}.scopeProjectId`, projectIds, "text"))
          .where(inList(knex, `${TableName.Membership}.actorUserId`, userIds, "uuid"))
          .distinct(
            knex.ref("scopeOrgId").withSchema(TableName.Membership).as("orgId"),
            knex.ref("scopeProjectId").withSchema(TableName.Membership).as("projectId"),
            knex.ref("actorUserId").withSchema(TableName.Membership).as("userId")
          )) as { orgId: string; projectId: string; userId: string }[];
        // isPending is not read: it isn't cleared when the user finishes signup, and grants ignore it too.
        const viaGroupRows = (await knex(TableName.UserGroupMembership)
          .join(
            TableName.Membership,
            `${TableName.Membership}.actorGroupId`,
            `${TableName.UserGroupMembership}.groupId`
          )
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(inList(knex, `${TableName.Membership}.scopeProjectId`, projectIds, "text"))
          .where(inList(knex, `${TableName.UserGroupMembership}.userId`, userIds, "uuid"))
          .distinct(
            knex.ref("scopeOrgId").withSchema(TableName.Membership).as("orgId"),
            knex.ref("scopeProjectId").withSchema(TableName.Membership).as("projectId"),
            knex.ref("userId").withSchema(TableName.UserGroupMembership).as("userId")
          )) as { orgId: string; projectId: string; userId: string }[];
        [...directRows, ...viaGroupRows].forEach((row) =>
          usersInProjects.add(key(row.orgId, row.projectId, row.userId))
        );
      }

      if (groupIds.length) {
        const groups = (await knex(TableName.Groups)
          .where(inList(knex, "id", groupIds, "uuid"))
          .select("id", "orgId")) as { id: string; orgId: string }[];
        groups.forEach((group) => groupOrgs.set(group.id, group.orgId));
      }

      if (groupIds.length && projectIds.length) {
        const projectRows = (await knex(TableName.Membership)
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(inList(knex, `${TableName.Membership}.scopeProjectId`, projectIds, "text"))
          .where(inList(knex, `${TableName.Membership}.actorGroupId`, groupIds, "uuid"))
          .distinct("scopeOrgId", "scopeProjectId", "actorGroupId")) as {
          scopeOrgId: string;
          scopeProjectId: string;
          actorGroupId: string;
        }[];
        projectRows.forEach((row) => groupsInProjects.add(key(row.scopeOrgId, row.scopeProjectId, row.actorGroupId)));
      }

      return scopes.map(({ orgId, projectId, userIds: scopeUserIds, groupIds: scopeGroupIds }) => ({
        orgId,
        projectId,
        userIds: new Set(
          scopeUserIds.filter(
            (userId) =>
              usersInOrgs.has(key(orgId, userId)) && (!projectId || usersInProjects.has(key(orgId, projectId, userId)))
          )
        ),
        groupIds: new Set(
          scopeGroupIds.filter((groupId) =>
            projectId ? groupsInProjects.has(key(orgId, projectId, groupId)) : groupOrgs.get(groupId) === orgId
          )
        )
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find principals in scopes" });
    }
  }

  async findProjectMemberIds(
    { projectId, userIds, groupIds }: { projectId: string; userIds: string[]; groupIds: string[] },
    options?: TReadOptions
  ): Promise<{ userIds: Set<string>; groupIds: Set<string> }> {
    try {
      const knex = this.connection.reader(options);
      const projectRows = () =>
        knex(TableName.Membership)
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(`${TableName.Membership}.scopeProjectId`, projectId);
      const [direct, viaGroup, groups] = await Promise.all([
        userIds.length
          ? (projectRows()
              .where(inList(knex, `${TableName.Membership}.actorUserId`, userIds, "uuid"))
              .distinct(`${TableName.Membership}.actorUserId`)
              .pluck(`${TableName.Membership}.actorUserId`) as Promise<string[]>)
          : [],
        userIds.length
          ? (knex(TableName.UserGroupMembership)
              .join(
                TableName.Membership,
                `${TableName.UserGroupMembership}.groupId`,
                `${TableName.Membership}.actorGroupId`
              )
              .where(`${TableName.Membership}.scope`, AccessScope.Project)
              .where(`${TableName.Membership}.scopeProjectId`, projectId)
              .where(inList(knex, `${TableName.UserGroupMembership}.userId`, userIds, "uuid"))
              .distinct(`${TableName.UserGroupMembership}.userId`)
              .pluck(`${TableName.UserGroupMembership}.userId`) as Promise<string[]>)
          : [],
        groupIds.length
          ? (projectRows()
              .where(inList(knex, `${TableName.Membership}.actorGroupId`, groupIds, "uuid"))
              .distinct(`${TableName.Membership}.actorGroupId`)
              .pluck(`${TableName.Membership}.actorGroupId`) as Promise<string[]>)
          : []
      ]);
      return { userIds: new Set([...direct, ...viaGroup]), groupIds: new Set(groups) };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project member ids" });
    }
  }

  async findOwnUserOrgMemberships(
    { orgId, userIds }: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<Map<string, TOwnOrgMembershipState>> {
    if (!userIds.length) return new Map();
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.Membership)
        .where({ scope: AccessScope.Organization, scopeOrgId: orgId })
        .where(inList(knex, "actorUserId", userIds, "uuid"))
        .select(knex.ref("actorUserId").as("userId"), "isActive", "status")) as {
        userId: string;
        isActive: boolean;
        status: string | null;
      }[];
      return new Map(rows.map(({ userId, isActive, status }) => [userId, { isActive, status }]));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find own user org memberships" });
    }
  }

  async filterDirectProjectMemberships(
    { orgId, actor, projectIds }: { orgId: string; actor: Actor; projectIds: string[] },
    options?: TReadOptions
  ): Promise<string[]> {
    if (!projectIds.length) return [];
    try {
      const rows = (await this.connection
        .reader(options)(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .where(`${TableName.Membership}.${MembershipStore.actorColumn(actor.type)}`, actor.id)
        .whereIn(`${TableName.Membership}.scopeProjectId`, projectIds)
        .distinct(`${TableName.Membership}.scopeProjectId`)) as { scopeProjectId: string }[];
      const held = new Set(rows.map((row) => row.scopeProjectId));
      return [...new Set(projectIds)].filter((projectId) => held.has(projectId));
    } catch (error) {
      throw new DatabaseError({ error, name: "Filter direct project memberships" });
    }
  }

  async findUserGroupsInOrg(
    { orgId, userId }: { orgId: string; userId: string },
    options?: TReadOptions
  ): Promise<Group[]> {
    try {
      const knex = this.connection.reader(options);
      const groupsInOrg = knex(TableName.Membership)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .whereNotNull(`${TableName.Membership}.actorGroupId`)
        .select(`${TableName.Membership}.actorGroupId`);
      const rows = (await knex(TableName.UserGroupMembership)
        .where(`${TableName.UserGroupMembership}.userId`, userId)
        .whereIn(`${TableName.UserGroupMembership}.groupId`, groupsInOrg)
        .join(TableName.Groups, `${TableName.UserGroupMembership}.groupId`, `${TableName.Groups}.id`)
        .select(
          `${TableName.Groups}.id`,
          `${TableName.Groups}.name`,
          `${TableName.Groups}.slug`,
          `${TableName.Groups}.orgId`,
          `${TableName.Groups}.createdAt`,
          `${TableName.Groups}.updatedAt`
        )) as TGroupRecord[];
      return rows.map((row) => Group.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user groups in org" });
    }
  }

  async findGroupIdsByUserInOrg(
    { orgId, userIds }: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<Map<string, string[]>> {
    if (!userIds.length) return new Map();
    try {
      const knex = this.connection.reader(options);
      const groupsInOrg = knex(TableName.Membership)
        .where({ scope: AccessScope.Organization, scopeOrgId: orgId })
        .whereNotNull("actorGroupId")
        .select("actorGroupId");
      const rows = (await knex(TableName.UserGroupMembership)
        .where(inList(knex, "userId", userIds, "uuid"))
        .whereIn("groupId", groupsInOrg)
        .select("userId", "groupId")) as { userId: string; groupId: string }[];
      const groupIds = new Map<string, string[]>();
      rows.forEach(({ userId, groupId }) => groupIds.set(userId, [...(groupIds.get(userId) ?? []), groupId]));
      return groupIds;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find group ids by user in org" });
    }
  }

  async saveProjectFavorites(membership: Membership): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.Membership)
        .where("id", membership.id)
        .update({ projectFavorites: membership.projectFavorites });
    } catch (error) {
      throw new DatabaseError({ error, name: "Save project favorites" });
    }
  }

  async recordUserLogin({
    userId,
    orgId,
    authMethod,
    at
  }: {
    userId: string;
    orgId: string;
    authMethod: string;
    at: Date;
  }): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.Membership)
        .where({ actorUserId: userId, scopeOrgId: orgId, scope: AccessScope.Organization })
        .update({ lastLoginAuthMethod: authMethod, lastLoginTime: at });
    } catch (error) {
      throw new DatabaseError({ error, name: "Record user login" });
    }
  }

  async recordIdentityLogin({
    identityId,
    orgId,
    projectId,
    authMethod,
    at
  }: {
    identityId: string;
    orgId: string;
    projectId?: string | null;
    authMethod: string;
    at: Date;
  }): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.Membership)
        .where(
          projectId
            ? { scope: AccessScope.Project, scopeOrgId: orgId, scopeProjectId: projectId, actorIdentityId: identityId }
            : { scope: AccessScope.Organization, scopeOrgId: orgId, actorIdentityId: identityId }
        )
        .update({ lastLoginAuthMethod: authMethod, lastLoginTime: at });
    } catch (error) {
      throw new DatabaseError({ error, name: "Record identity login" });
    }
  }

  async acceptUserInvitation({
    userId,
    orgId,
    onlyIfInvited
  }: {
    userId: string;
    orgId: string;
    onlyIfInvited: boolean;
  }): Promise<void> {
    try {
      const query = this.connection
        .writer()(TableName.Membership)
        .where({ actorUserId: userId, scopeOrgId: orgId, scope: AccessScope.Organization });
      if (onlyIfInvited) void query.where({ status: OrgMembershipStatus.Invited });
      await query.update({ status: OrgMembershipStatus.Accepted });
    } catch (error) {
      throw new DatabaseError({ error, name: "Accept user invitation" });
    }
  }

  async listInvitationsDue(now: Date, options?: TReadOptions): Promise<TDueInvitation[]> {
    const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const oneMonthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const twelveMonthsAgo = new Date(now.getTime() - 360 * 24 * 60 * 60 * 1000);
    try {
      const rows = (await this.connection
        .reader(options)(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .where("status", OrgMembershipStatus.Invited)
        .where((qb) => {
          void qb
            .whereNull(`${TableName.Membership}.lastInvitedAt`)
            .whereBetween(`${TableName.Membership}.createdAt`, [twelveMonthsAgo, oneWeekAgo]);
          void qb.orWhere((inner) => {
            void inner
              .where(`${TableName.Membership}.lastInvitedAt`, "<", oneWeekAgo)
              .where(`${TableName.Membership}.createdAt`, ">", oneMonthAgo);
          });
        })
        .select("id", "scopeOrgId", "actorUserId", "inviteEmail")) as Pick<
        TMemberships,
        "id" | "scopeOrgId" | "actorUserId" | "inviteEmail"
      >[];
      return rows.map((row) => ({
        membershipId: row.id,
        orgId: row.scopeOrgId,
        userId: row.actorUserId as string,
        inviteEmail: row.inviteEmail ?? null
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "List invitations due" });
    }
  }

  async markInvited({ membershipIds, at }: { membershipIds: string[]; at: Date }): Promise<void> {
    if (!membershipIds.length) return;
    try {
      await this.connection
        .writer()(TableName.Membership)
        .whereIn("id", membershipIds)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .update({ lastInvitedAt: at });
    } catch (error) {
      throw new DatabaseError({ error, name: "Mark invited" });
    }
  }

  async findGroupMembership(
    scope: TGroupMembershipScope,
    groupId: string,
    options?: TReadOptions
  ): Promise<TGroupMembershipView | null> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await selectGroupView(
        joinedGroupMemberships(knex, scope).where(`${TableName.Membership}.actorGroupId`, groupId),
        knex
      )) as TGroupMembershipRow[];
      return foldGroupRows(rows)[0] ?? null;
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
      const totalCount = toCount(countRow?.count);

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

      const rows = (await selectGroupView(
        joinedGroupMemberships(knex, scope)
          .whereIn(`${TableName.Membership}.id`, pageIds)
          .orderByRaw(rowOrderBy)
          .orderBy(`${TableName.Membership}.id`, "asc"),
        knex
      )) as TGroupMembershipRow[];
      return { memberships: foldGroupRows(rows), totalCount };
    } catch (error) {
      throw new DatabaseError({ error, name: "List group memberships" });
    }
  }

  private static async reachingOrgActors(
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

  private static async activeOrgActors(
    knex: Knex,
    orgId: string,
    ids: string[],
    actorColumn: "actorUserId" | "actorIdentityId",
    kind: "user" | "identity",
    { acceptedOrUnset = false }: { acceptedOrUnset?: boolean } = {}
  ): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const groupTable = kind === "user" ? TableName.UserGroupMembership : TableName.IdentityGroupMembership;
    const groupActorColumn = kind === "user" ? "userId" : "identityId";
    const orgRows = () => {
      const rows = knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId);
      return acceptedOrUnset
        ? rows.where((qb) => {
            void qb
              .where(`${TableName.Membership}.status`, OrgMembershipStatus.Accepted)
              .orWhereNull(`${TableName.Membership}.status`);
          })
        : rows;
    };

    const direct = (await orgRows()
      .whereIn(`${TableName.Membership}.${actorColumn}`, ids)
      .select(
        knex.ref(actorColumn).withSchema(TableName.Membership).as("actorId"),
        knex.ref("isActive").withSchema(TableName.Membership)
      )) as { actorId: string; isActive: boolean }[];
    const viaGroup = (await orgRows()
      .join(groupTable, `${groupTable}.groupId`, `${TableName.Membership}.actorGroupId`)
      .whereIn(`${groupTable}.${groupActorColumn}`, ids)
      .where(`${TableName.Membership}.isActive`, true)
      .select(knex.ref(groupActorColumn).withSchema(groupTable).as("actorId"))) as { actorId: string }[];

    return Membership.activeAccess(
      direct.map((row): [string, boolean] => [row.actorId, row.isActive]),
      viaGroup.map((row) => row.actorId)
    );
  }

  static actorColumn(type: TActorKind): "actorUserId" | "actorIdentityId" | "actorGroupId" {
    return MEMBERSHIP_ACTOR_COLUMNS[type];
  }

  private static acceptedUserMembers(knex: Knex, orgId: string) {
    return knex(TableName.Membership)
      .where({
        scopeOrgId: orgId,
        scope: AccessScope.Organization,
        status: OrgMembershipStatus.Accepted,
        isActive: true
      })
      .whereNotNull("actorUserId");
  }

  // Every role of each membership, in the order they were assigned. Memberships, their role assignments and the custom
  // roles are read apart: a role's permissions are large, and the same few roles repeat across a whole org.
  private static async identityMembershipDetails(
    knex: Knex,
    base: Knex.QueryBuilder
  ): Promise<TIdentityMembershipDetail[]> {
    const [memberships, assignments] = await Promise.all([
      base.clone().select(`${TableName.Membership}.*`) as Promise<TMemberships[]>,
      knex(TableName.MembershipRole)
        .whereIn(`${TableName.MembershipRole}.membershipId`, base.clone().select(`${TableName.Membership}.id`))
        .select(
          "id",
          "membershipId",
          "role",
          "customRoleId",
          "isTemporary",
          "temporaryMode",
          "temporaryRange",
          "temporaryAccessStartTime",
          "temporaryAccessEndTime",
          "createdAt",
          "updatedAt"
        )
        .orderBy("createdAt", "asc")
        .orderBy("id", "asc") as Promise<TIdentityMembershipAssignmentRow[]>
    ]);
    const customRoleIds = [...new Set(assignments.flatMap(({ customRoleId }) => (customRoleId ? [customRoleId] : [])))];
    const customRoles = new Map(
      (customRoleIds.length
        ? ((await knex(TableName.Role)
            .where(inList(knex, `${TableName.Role}.id`, customRoleIds, "uuid"))
            .select("id", "slug", "name", "description", "permissions")) as TCustomRoleRow[])
        : []
      ).map((role) => [role.id, role])
    );

    const rolesByMembership = new Map<string, TIdentityMembershipDetail["roles"]>();
    assignments.forEach((assignment) => {
      const customRole = assignment.customRoleId ? customRoles.get(assignment.customRoleId) : undefined;
      const role = {
        id: assignment.id,
        role: assignment.role,
        customRoleId: assignment.customRoleId ?? null,
        customRoleSlug: customRole?.slug ?? null,
        customRoleName: customRole?.name ?? null,
        customRoleDescription: customRole?.description ?? null,
        customRolePermissions: customRole?.permissions ?? null,
        isTemporary: Boolean(assignment.isTemporary),
        temporaryMode: assignment.temporaryMode ?? null,
        temporaryRange: assignment.temporaryRange ?? null,
        temporaryAccessStartTime: assignment.temporaryAccessStartTime ?? null,
        temporaryAccessEndTime: assignment.temporaryAccessEndTime ?? null,
        createdAt: assignment.createdAt,
        updatedAt: assignment.updatedAt
      };
      const roles = rolesByMembership.get(assignment.membershipId);
      if (roles) roles.push(role);
      else rolesByMembership.set(assignment.membershipId, [role]);
    });
    return memberships.map((membership) => ({ ...membership, roles: rolesByMembership.get(membership.id) ?? [] }));
  }

  private static async withRoles(knex: Knex, rows: TMemberships[]): Promise<Membership[]> {
    if (!rows.length) return [];
    const roleRows = (await knex(TableName.MembershipRole)
      .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
      .where(
        inList(
          knex,
          `${TableName.MembershipRole}.membershipId`,
          rows.map((row) => row.id),
          "uuid"
        )
      )
      // Roles saved together share createdAt, so the slug breaks the tie: membership_roles.id is a random UUID, and
      // ordering by it would change which role a membership lists first every time its roles are saved.
      .orderBy(`${TableName.MembershipRole}.createdAt`, "asc")
      .orderByRaw("coalesce(??, ??) asc", [`${TableName.Role}.slug`, `${TableName.MembershipRole}.role`])
      .orderBy(`${TableName.MembershipRole}.id`, "asc")
      .select(
        `${TableName.MembershipRole}.*`,
        knex.ref("slug").withSchema(TableName.Role).as("customRoleSlug"),
        knex.ref("name").withSchema(TableName.Role).as("customRoleName"),
        knex.ref("permissions").withSchema(TableName.Role).as("customRolePermissions")
      )) as (TMembershipRoles & Omit<TRoleAssignmentRecord, keyof TMembershipRoles>)[];
    const rolesByMembership = new Map<string, typeof roleRows>();
    roleRows.forEach((role) => {
      const roles = rolesByMembership.get(role.membershipId);
      if (roles) roles.push(role);
      else rolesByMembership.set(role.membershipId, [role]);
    });
    return rows.map((row) => Membership.restore({ ...row, roles: rolesByMembership.get(row.id) ?? [] }));
  }
}
