import { Knex } from "knex";

import { AccessScope, TableName, TGroups } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import { Group } from "../../ce/models/group";
import { TOrgGroup, TOrgGroupRoleEntry, TOwnGroupsQuery } from "../../ce/services/dependencies";
import { TGroupStore } from "../services/dependencies";

const nameOrSlugTaken = () =>
  new RuleViolationError({
    message: `This name or slug is already in use by another group in your organization. Please choose a different one.`
  });

type TOrgGroupRow = TGroups & {
  membershipId: string;
  membershipRoleId: string;
  membershipRole: string;
  customRoleId: string | null;
  customRoleSlug: string | null;
  customRoleName: string | null;
  isTemporary: boolean;
  temporaryAccessEndTime: Date | null;
};

type TOrgGroupRoleRow = TGroups & { role: string; roleId: string | null };

export class GroupStore implements TGroupStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insert(group: Group): Promise<Group> {
    try {
      const { id, orgId, name, slug } = group.toJSON();
      const [row] = await this.connection
        .writer()<TGroups>(TableName.Groups)
        .insert({ id, orgId, name, slug })
        .returning("*");
      return Group.restore(row);
    } catch (error) {
      if ((error as { code?: string }).code === DatabaseErrorCode.UniqueViolation) throw nameOrSlugTaken();
      throw new DatabaseError({ error, name: "CreateGroup" });
    }
  }

  async save(group: Group): Promise<Group> {
    try {
      const { id, name, slug } = group.toJSON();
      const [row] = await this.connection
        .writer()<TGroups>(TableName.Groups)
        .where({ id })
        .update({ name, slug })
        .returning("*");
      return Group.restore(row);
    } catch (error) {
      if ((error as { code?: string }).code === DatabaseErrorCode.UniqueViolation) throw nameOrSlugTaken();
      throw new DatabaseError({ error, name: "RenameGroup" });
    }
  }

  async findByIdForUpdate(groupId: string): Promise<Group | null> {
    try {
      const row = await this.connection.writer()<TGroups>(TableName.Groups).where({ id: groupId }).forUpdate().first();
      return row ? Group.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindGroupForUpdate" });
    }
  }

  async findOrgGroup(
    { orgId, groupId }: { orgId: string; groupId: string },
    options?: TReadOptions
  ): Promise<TOrgGroup | null> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.Membership)
        .join(TableName.Groups, `${TableName.Groups}.id`, `${TableName.Membership}.actorGroupId`)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.actorGroupId`, groupId)
        .select(selectAllTableCols(TableName.Groups))
        .select(
          knex.ref("id").withSchema(TableName.Membership).as("membershipId"),
          knex.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
          knex.ref("role").withSchema(TableName.MembershipRole).as("membershipRole"),
          knex.ref("customRoleId").withSchema(TableName.MembershipRole),
          knex.ref("isTemporary").withSchema(TableName.MembershipRole),
          knex.ref("temporaryAccessEndTime").withSchema(TableName.MembershipRole),
          knex.ref("slug").withSchema(TableName.Role).as("customRoleSlug"),
          knex.ref("name").withSchema(TableName.Role).as("customRoleName")
        )
        .orderBy(`${TableName.MembershipRole}.createdAt`, "asc")) as TOrgGroupRow[];
      if (!rows.length) return null;
      const [{ id, orgId: groupOrgId, name, slug, createdAt, updatedAt, membershipId }] = rows;
      return {
        group: Group.restore({ id, orgId: groupOrgId, name, slug, createdAt, updatedAt }),
        membershipId,
        roles: rows.map((row) => ({
          id: row.membershipRoleId,
          role: row.membershipRole,
          customRoleId: row.customRoleId ?? null,
          customRoleSlug: row.customRoleSlug ?? null,
          customRoleName: row.customRoleName ?? null,
          isTemporary: Boolean(row.isTemporary),
          temporaryAccessEndTime: row.temporaryAccessEndTime ?? null
        }))
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOrgGroup" });
    }
  }

  async listOwnedByOrg(
    { offset, limit, ...query }: TOwnGroupsQuery & { offset: number; limit: number },
    options?: TReadOptions
  ): Promise<Group[]> {
    try {
      const rows = GroupStore.ownedByOrg(this.connection.reader(options), query)
        .select(selectAllTableCols(TableName.Groups))
        .orderBy("id", "asc");
      if (limit) void rows.limit(limit);
      if (offset && offset > 0) void rows.offset(offset);
      return ((await rows) as TGroups[]).map((row) => Group.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find groups" });
    }
  }

  async countOwnedByOrg(query: TOwnGroupsQuery, options?: TReadOptions): Promise<number> {
    try {
      const doc = (await GroupStore.ownedByOrg(this.connection.reader(options), query)
        .count({ count: "*" })
        .first()) as { count?: string | number } | undefined;
      return toCount(doc?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count groups" });
    }
  }

  async countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number> {
    try {
      const reader = this.connection.reader(options);
      const doc = (await reader(TableName.Groups)
        .whereIn(
          "orgId",
          reader(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count({ count: "*" })
        .first()) as { count?: string | number } | undefined;
      return toCount(doc?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountGroupsInOrgTree" });
    }
  }

  async findOwnedByOrg(
    { orgId, groupId }: { orgId: string; groupId: string },
    options?: TReadOptions
  ): Promise<Group | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.Groups).where({ id: groupId, orgId }).first()) as
        | TGroups
        | undefined;
      return row ? Group.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOwnGroup" });
    }
  }

  async findOwnedByOrgByName(
    { orgId, name }: { orgId: string; name: string },
    options?: TReadOptions
  ): Promise<Group | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.Groups).where({ name, orgId }).first()) as
        | TGroups
        | undefined;
      return row ? Group.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOwnGroupByName" });
    }
  }

  async listOrgGroups(orgId: string, options?: TReadOptions): Promise<TOrgGroupRoleEntry[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.Groups)
        .join(TableName.Membership, `${TableName.Groups}.id`, `${TableName.Membership}.actorGroupId`)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .select(selectAllTableCols(TableName.Groups))
        .select(knex.ref("role").withSchema(TableName.MembershipRole))
        .select(knex.ref("customRoleId").withSchema(TableName.MembershipRole).as("roleId"))) as TOrgGroupRoleRow[];
      return rows.map(({ role, roleId, ...group }) => ({ group: Group.restore(group), role, roleId }));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListOrgGroups" });
    }
  }

  private static ownedByOrg(knex: Knex, { orgId, name, id }: TOwnGroupsQuery) {
    return knex(TableName.Groups).where({
      orgId,
      ...(name !== undefined && { name }),
      ...(id !== undefined && { id })
    });
  }
}
