import { TableName, TIdentities } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { Identity } from "../models/identity";
import { TIdentityNameSearch, TIdentityStore } from "../services/dependencies";

const toRecord = (row: TIdentities) => ({
  id: row.id,
  name: row.name,
  orgId: row.orgId,
  projectId: row.projectId ?? null,
  hasDeleteProtection: row.hasDeleteProtection,
  authMethod: row.authMethod ?? null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});

export class IdentityStore implements TIdentityStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(identityId: string, options?: TReadOptions): Promise<Identity | null> {
    if (!isUuidV4(identityId)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.Identity).where({ id: identityId }).first()) as
        | TIdentities
        | undefined;
      return row ? Identity.restore(toRecord(row)) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityById" });
    }
  }

  async findByIds(identityIds: string[], options?: TReadOptions): Promise<Identity[]> {
    const ids = identityIds.filter(isUuidV4);
    if (!ids.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.Identity).where(inList(knex, "id", ids, "uuid"))) as TIdentities[];
      return rows.map((row) => Identity.restore(toRecord(row)));
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentitiesByIds" });
    }
  }

  async searchByName(
    { searchTerm, limit, offset }: TIdentityNameSearch,
    options?: TReadOptions
  ): Promise<{ identities: Identity[]; total: number }> {
    try {
      const query = this.connection.reader(options)(TableName.Identity);
      if (searchTerm) void query.whereILike("name", `%${sanitizeSqlLikeString(searchTerm)}%`);
      const [rows, totalRow] = await Promise.all([
        query.clone().orderBy("name").limit(limit).offset(offset).select("*") as Promise<TIdentities[]>,
        query.clone().countDistinct(`${TableName.Identity}.id`, { as: "count" }).first() as Promise<
          { count?: string | number } | undefined
        >
      ]);
      return { identities: rows.map((row) => Identity.restore(toRecord(row))), total: toCount(totalRow?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "Get identities by filter" });
    }
  }

  async insert(identity: Identity): Promise<void> {
    try {
      await this.connection.writer()(TableName.Identity).insert(identity.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertIdentity" });
    }
  }

  // Writes only the columns the identity's methods set: a rename leaves delete protection as another request saved it.
  async update(identity: Identity): Promise<void> {
    const changes = identity.changes();
    if (!Object.keys(changes).length) return;
    try {
      await this.connection.writer()(TableName.Identity).where({ id: identity.id }).update(changes);
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateIdentity" });
    }
  }

  async deleteById(identityId: string): Promise<boolean> {
    if (!isUuidV4(identityId)) return false;
    try {
      const deleted = await this.connection.writer()(TableName.Identity).where({ id: identityId }).delete();
      return deleted > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteIdentity" });
    }
  }
}
