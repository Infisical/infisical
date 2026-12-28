import { TableName } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { OrderByDirection } from "@app/lib/types";

import { TSubOrganization, TSubOrgStoreListQuery, TSubOrgStore } from "../services/dependencies";

const COLUMNS = ["id", "name", "slug", "rootOrgId", "parentOrgId", "createdAt", "updatedAt"].map(
  (column) => `${TableName.Organization}.${column}`
);

export class SubOrgStore implements TSubOrgStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findInRoot(
    { rootOrgId, id }: { rootOrgId: string; id: string },
    options?: TReadOptions
  ): Promise<TSubOrganization | null> {
    try {
      const row = await this.connection.reader(options)(TableName.Organization).where({ rootOrgId, id }).first(COLUMNS);
      return (row as unknown as TSubOrganization | undefined) ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSubOrg" });
    }
  }

  async findByParentAndSlug(
    { parentOrgId, slug }: { parentOrgId: string; slug: string },
    options?: TReadOptions
  ): Promise<TSubOrganization | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.Organization)
        .where({ parentOrgId, slug })
        .first(COLUMNS);
      return (row as unknown as TSubOrganization | undefined) ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSubOrgBySlug" });
    }
  }

  async countInRoot(rootOrgId: string, options?: TReadOptions): Promise<number> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where({ rootOrgId })
        .count({ count: "*" })
        .first()) as { count?: string | number } | undefined;
      return toCount(row?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountSubOrgs" });
    }
  }

  async findInRootBySlug(
    { rootOrgId, slug }: { rootOrgId: string; slug: string },
    options?: TReadOptions
  ): Promise<TSubOrganization | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.Organization)
        .where({ rootOrgId, slug })
        .first(COLUMNS);
      return (row as unknown as TSubOrganization | undefined) ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSubOrgInRootBySlug" });
    }
  }

  async list(
    {
      rootOrgId,
      orgIds,
      search,
      orderBy = "name",
      orderDirection = OrderByDirection.ASC,
      limit = 25,
      offset = 0
    }: TSubOrgStoreListQuery,
    options?: TReadOptions
  ): Promise<{ subOrgs: TSubOrganization[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Organization).where(`${TableName.Organization}.rootOrgId`, rootOrgId);
      if (orgIds) void query.where(inList(knex, `${TableName.Organization}.id`, orgIds, "uuid"));
      if (search) void query.whereILike(`${TableName.Organization}.name`, `%${sanitizeSqlLikeString(search)}%`);

      const [total, rows] = await Promise.all([
        query.clone().count({ count: "*" }).first() as Promise<{ count?: string | number } | undefined>,
        query
          .clone()
          .select(COLUMNS)
          .orderBy(`${TableName.Organization}.${orderBy}`, orderDirection)
          .limit(limit)
          .offset(offset) as unknown as Promise<TSubOrganization[]>
      ]);
      return { subOrgs: rows, totalCount: toCount(total?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSubOrgs" });
    }
  }
}
