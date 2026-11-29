import { Knex } from "knex";

import { AccessScope, RESOURCE_SCOPE, TableName, TMembershipRoles, TMemberships } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { ActorRef } from "../models/actor-ref";
import { Membership, TMembershipScope } from "../models/membership";
import { TRoleAssignmentRecord } from "../models/role-assignment";
import { TMembershipStore, TOrgActors, TProjectResourceActors } from "../services/dependencies";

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

// memberships and their membership_roles, one Membership each.
export class MembershipStore implements TMembershipStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByActors(scope: TMembershipScope, actors: ActorRef[], options?: TReadOptions): Promise<Membership[]> {
    if (!actors.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await scopeFilter(knex, scope)
        .where((qb) => {
          actors.forEach((actor) => {
            void qb.orWhere(`${TableName.Membership}.${actor.column}`, actor.id);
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
    { orgId, projectId, actor }: { orgId: string; projectId: string; actor: ActorRef },
    options?: TReadOptions
  ): Promise<Membership[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.Membership)
        .where({ scopeOrgId: orgId, scopeProjectId: projectId, [actor.column]: actor.id })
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

  async findByIds(ids: string[], options?: TReadOptions): Promise<Membership[]> {
    if (!ids.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.Membership).whereIn("id", ids).select("*").orderBy("id")) as TMemberships[];
      return await MembershipStore.withRoles(knex, rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find memberships by ids" });
    }
  }

  async listByScope(
    scope: TMembershipScope,
    { actorType }: { actorType?: ActorRef["type"] },
    options?: TReadOptions
  ): Promise<Membership[]> {
    try {
      const knex = this.connection.reader(options);
      const query = scopeFilter(knex, scope).select(`${TableName.Membership}.*`).orderBy(`${TableName.Membership}.id`);
      if (actorType) void query.whereNotNull(`${TableName.Membership}.${ActorRef.columnOf(actorType)}`);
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

  async save(membership: Membership): Promise<void> {
    const { roles, ...row } = membership.toJSON();
    try {
      const knex = this.connection.writer();
      await knex(TableName.Membership)
        .where("id", row.id)
        .update({ isActive: row.isActive, status: row.status ?? null });
      await knex(TableName.MembershipRole).where("membershipId", row.id).delete();
      if (roles.length) await knex(TableName.MembershipRole).insert(roles.map((role) => toRoleRow(row.id, role)));
    } catch (error) {
      throw new DatabaseError({ error, name: "Save membership" });
    }
  }

  async deleteByIds(ids: string[]): Promise<void> {
    if (!ids.length) return;
    try {
      const knex = this.connection.writer();
      await knex(TableName.MembershipRole).whereIn("membershipId", ids).delete();
      await knex(TableName.Membership).whereIn("id", ids).delete();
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
        .whereIn("scopeProjectId", projectIds)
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

  async lockByIds(ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    try {
      const rows = (await this.connection
        .writer()(TableName.Membership)
        .whereIn("id", ids)
        .orderBy("id")
        .select("id")
        .forUpdate()) as { id: string }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock memberships by id" });
    }
  }

  private static async withRoles(knex: Knex, rows: TMemberships[]): Promise<Membership[]> {
    if (!rows.length) return [];
    const roleRows = (await knex(TableName.MembershipRole)
      .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
      .whereIn(
        `${TableName.MembershipRole}.membershipId`,
        rows.map((row) => row.id)
      )
      .orderBy(`${TableName.MembershipRole}.id`)
      .select(
        `${TableName.MembershipRole}.*`,
        knex.ref("slug").withSchema(TableName.Role).as("customRoleSlug"),
        knex.ref("name").withSchema(TableName.Role).as("customRoleName"),
        knex.ref("permissions").withSchema(TableName.Role).as("customRolePermissions")
      )) as (TMembershipRoles & Omit<TRoleAssignmentRecord, keyof TMembershipRoles>)[];
    return rows.map((row) =>
      Membership.restore({ ...row, roles: roleRows.filter((role) => role.membershipId === row.id) })
    );
  }
}
