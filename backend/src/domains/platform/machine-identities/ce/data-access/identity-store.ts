import { TableName, TIdentities } from "@app/db/schemas";
import { inList, ReadFrom, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { Identity } from "../models/identity";
import { goneSaveError, staleSaveError, unreadSaveError } from "../models/row-version";
import { TIdentityNameSearch, TIdentityStore } from "../services/dependencies";
import { takeVersion, TVersionedRow, VERSION_COLUMN, WITH_VERSION } from "./row-version";

const toRecord = (row: TIdentities & TVersionedRow) => ({
  id: row.id,
  name: row.name,
  orgId: row.orgId,
  projectId: row.projectId ?? null,
  hasDeleteProtection: row.hasDeleteProtection,
  isDisabled: row.isDisabled,
  authMethod: row.authMethod ?? null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  version: takeVersion(row).version
});

export class IdentityStore implements TIdentityStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(identityId: string, options?: TReadOptions): Promise<Identity | null> {
    if (!isUuidV4(identityId)) return null;
    try {
      const row = (await this.connection
        .reader(options)(TableName.Identity)
        .where({ id: identityId })
        .first(WITH_VERSION)) as TIdentities | undefined;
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
      const rows = (await knex(TableName.Identity)
        .where(inList(knex, "id", ids, "uuid"))
        .select(WITH_VERSION)) as TIdentities[];
      return rows.map((row) => Identity.restore(toRecord(row)));
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentitiesByIds" });
    }
  }

  async isDisabled(identityId: string): Promise<boolean> {
    if (!isUuidV4(identityId)) return false;
    try {
      const row = (await this.connection
        .reader({ readFrom: ReadFrom.Primary })(TableName.Identity)
        .where({ id: identityId })
        .first("isDisabled")) as Pick<TIdentities, "isDisabled"> | undefined;
      return Boolean(row?.isDisabled);
    } catch (error) {
      throw new DatabaseError({ error, name: "IsIdentityDisabled" });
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
        query.clone().orderBy("name").limit(limit).offset(offset).select(WITH_VERSION) as Promise<TIdentities[]>,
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
    const { version, ...record } = identity.toJSON();
    try {
      await this.connection.writer()(TableName.Identity).insert(record);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertIdentity" });
    }
  }

  async update(identity: Identity): Promise<void> {
    const { id, name, hasDeleteProtection, isDisabled, version } = identity.toJSON();
    if (version === null) throw unreadSaveError("Identity");
    let updated = 0;
    let exists = false;
    try {
      const db = this.connection.writer();
      updated = await db(TableName.Identity)
        .where({ id })
        .whereRaw("?? = ?", [VERSION_COLUMN, version])
        .update({ name, hasDeleteProtection, isDisabled });
      if (!updated) exists = Boolean(await db(TableName.Identity).where({ id }).first("id"));
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateIdentity" });
    }
    if (updated) return;
    if (exists) throw staleSaveError("The identity");
    throw goneSaveError("The identity");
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
