import { AccessScope, TableName, TGroups } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import { TOrgGroup } from "../../ce/services/dependencies";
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

export class GroupStore implements TGroupStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insert(group: { orgId: string; name: string; slug: string }): Promise<TGroups> {
    try {
      const [row] = await this.connection.writer()<TGroups>(TableName.Groups).insert(group).returning("*");
      return row;
    } catch (error) {
      if ((error as { code?: string }).code === DatabaseErrorCode.UniqueViolation) throw nameOrSlugTaken();
      throw new DatabaseError({ error, name: "CreateGroup" });
    }
  }

  async rename(groupId: string, changes: { name?: string; slug?: string }): Promise<TGroups> {
    try {
      const [row] = await this.connection
        .writer()<TGroups>(TableName.Groups)
        .where({ id: groupId })
        .update(changes)
        .returning("*");
      return row;
    } catch (error) {
      if ((error as { code?: string }).code === DatabaseErrorCode.UniqueViolation) throw nameOrSlugTaken();
      throw new DatabaseError({ error, name: "RenameGroup" });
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
      const [{ id, name, slug, createdAt, updatedAt, membershipId }] = rows;
      return {
        group: { id, orgId: rows[0].orgId, name, slug, createdAt, updatedAt },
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

  async listOrgGroups(
    orgId: string,
    options?: TReadOptions
  ): Promise<(TGroups & { role: string; roleId: string | null })[]> {
    try {
      const knex = this.connection.reader(options);
      const rows: (TGroups & { role: string; roleId: string | null })[] = await knex(TableName.Groups)
        .join(TableName.Membership, `${TableName.Groups}.id`, `${TableName.Membership}.actorGroupId`)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .select(selectAllTableCols(TableName.Groups))
        .select(knex.ref("role").withSchema(TableName.MembershipRole))
        .select(knex.ref("customRoleId").withSchema(TableName.MembershipRole).as("roleId"));
      return rows;
    } catch (error) {
      throw new DatabaseError({ error, name: "ListOrgGroups" });
    }
  }
}
