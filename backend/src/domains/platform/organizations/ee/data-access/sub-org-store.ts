import { Knex } from "knex";

import { AccessScope, TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { OrderByDirection } from "@app/lib/types";

import { SubOrganization, TNewSubOrganization, TSubOrganizationRecord } from "../models/sub-organization";
import { TSubOrgListQuery, TSubOrgStore } from "../services/dependencies";

const COLUMNS = ["id", "name", "slug", "rootOrgId", "parentOrgId", "createdAt", "updatedAt"].map(
  (column) => `${TableName.Organization}.${column}`
);

const restore = (row: TSubOrganizationRecord) => SubOrganization.restore(row);

export class SubOrgStore implements TSubOrgStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findInRoot(
    { rootOrgId, id }: { rootOrgId: string; id: string },
    options?: TReadOptions
  ): Promise<SubOrganization | null> {
    try {
      const row = await this.connection.reader(options)(TableName.Organization).where({ rootOrgId, id }).first(COLUMNS);
      return row ? restore(row as unknown as TSubOrganizationRecord) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSubOrg" });
    }
  }

  async findByParentAndSlug(
    { parentOrgId, slug }: { parentOrgId: string; slug: string },
    options?: TReadOptions
  ): Promise<SubOrganization | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.Organization)
        .where({ parentOrgId, slug })
        .first(COLUMNS);
      return row ? restore(row as unknown as TSubOrganizationRecord) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSubOrgBySlug" });
    }
  }

  async list(
    {
      rootOrgId,
      accessibleTo,
      search,
      orderBy = "name",
      orderDirection = OrderByDirection.ASC,
      limit = 25,
      offset = 0
    }: TSubOrgListQuery,
    options?: TReadOptions
  ): Promise<{ subOrgs: SubOrganization[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Organization).where(`${TableName.Organization}.rootOrgId`, rootOrgId);
      if (accessibleTo) {
        const { actorType, actorId } = accessibleTo;
        const isUser = actorType === ActorType.USER;
        const actorGroupIds = (
          isUser
            ? knex(TableName.UserGroupMembership).where("userId", actorId).select("groupId")
            : knex(TableName.IdentityGroupMembership).where("identityId", actorId).select("groupId")
        ) as Knex.QueryBuilder;
        const accessibleOrgIds = knex(TableName.Membership)
          .where(`${TableName.Membership}.scope`, AccessScope.Organization)
          .whereIn(
            `${TableName.Membership}.scopeOrgId`,
            knex(TableName.Organization).where("rootOrgId", rootOrgId).select("id")
          )
          .andWhere((qb) => {
            void qb
              .where(
                isUser ? `${TableName.Membership}.actorUserId` : `${TableName.Membership}.actorIdentityId`,
                actorId
              )
              .orWhereIn(`${TableName.Membership}.actorGroupId`, actorGroupIds);
          })
          .select(`${TableName.Membership}.scopeOrgId`);
        void query.whereIn(`${TableName.Organization}.id`, accessibleOrgIds);
      }
      if (search) void query.whereILike(`${TableName.Organization}.name`, `%${sanitizeSqlLikeString(search)}%`);

      const [total, rows] = await Promise.all([
        query.clone().count({ count: "*" }).first() as Promise<{ count?: string | number } | undefined>,
        query
          .clone()
          .select(COLUMNS)
          .orderBy(`${TableName.Organization}.${orderBy}`, orderDirection)
          .limit(limit)
          .offset(offset) as unknown as Promise<TSubOrganizationRecord[]>
      ]);
      return { subOrgs: rows.map(restore), totalCount: Number(total?.count ?? 0) };
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSubOrgs" });
    }
  }

  async insert(subOrg: TNewSubOrganization): Promise<SubOrganization> {
    try {
      const [row] = await this.connection.writer()(TableName.Organization).insert(subOrg).returning(COLUMNS);
      return restore(row as TSubOrganizationRecord);
    } catch (error) {
      throw new DatabaseError({ error, name: "CreateSubOrg" });
    }
  }

  async rename(id: string, changes: { name?: string; slug?: string }): Promise<SubOrganization> {
    try {
      const [row] = await this.connection
        .writer()(TableName.Organization)
        .where({ id })
        .update(changes)
        .returning(COLUMNS);
      return restore(row as TSubOrganizationRecord);
    } catch (error) {
      throw new DatabaseError({ error, name: "RenameSubOrg" });
    }
  }
}
