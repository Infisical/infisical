import { TableName } from "@app/db/schemas";
import { ReadFrom, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { TTrustedIp } from "../models/access-token-policy";
import { TAuthMethodConfig, TAuthMethodConfigRecord } from "../models/auth-method-config";
import { TAuthMethodStore } from "../services/dependencies";

export type TAuthMethodTable<TModel, TRecord extends TAuthMethodConfigRecord> = {
  table: TableName;
  // Prefixes the DatabaseError names, e.g. "IdentityAwsAuth".
  name: string;
  restore: (record: TRecord) => TModel;
  // jsonb columns: knex would write a JS array as a Postgres array, so they are written as JSON text. A null stays SQL
  // null, which LDAP's allowedFields reads as no restriction.
  jsonColumns?: (keyof TRecord)[];
  // AliCloud, SPIFFE and TLS cert have no accessTokenPeriod column: their tokens are never periodic.
  withoutAccessTokenPeriod?: boolean;
};

// bigint columns come back from pg as strings.
const NUMERIC_COLUMNS = [
  "accessTokenTTL",
  "accessTokenMaxTTL",
  "accessTokenNumUsesLimit",
  "accessTokenPeriod"
] as const;

// The Postgres store for one auth method's config table. A method's store extends it with its own lookups.
export class AuthMethodStore<
  TModel extends TAuthMethodConfig<TRecord>,
  TRecord extends TAuthMethodConfigRecord
> implements TAuthMethodStore<TModel> {
  constructor(
    protected readonly connection: TStoreConnection,
    protected readonly config: TAuthMethodTable<TModel, TRecord>
  ) {}

  async findByIdentityId(identityId: string, options?: TReadOptions): Promise<TModel | null> {
    if (!isUuidV4(identityId)) return null;
    try {
      const row = (await this.connection.reader(options)(this.config.table).where({ identityId }).first()) as
        | TRecord
        | undefined;
      return row ? this.toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: `Find${this.config.name}ByIdentityId` });
    }
  }

  async insert(model: TModel): Promise<TModel> {
    const { createdAt, updatedAt, ...record } = model.toJSON();
    try {
      const [row] = (await this.connection
        .writer()(this.config.table)
        .insert(this.toColumns(record as Partial<TRecord>))
        .returning("*")) as TRecord[];
      return this.toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: `Insert${this.config.name}` });
    }
  }

  // Writes only the columns the model's methods set, so a column another request changed since the read keeps its value.
  async update(model: TModel): Promise<TModel> {
    const { id, identityId, createdAt, updatedAt, ...changes } = model.changes() as Partial<TRecord>;
    try {
      const query = this.connection.writer()(this.config.table).where({ id: model.id });
      const [row] = (
        Object.keys(changes).length
          ? await query.update(this.toColumns(changes as Partial<TRecord>)).returning("*")
          : [await query.first()]
      ) as (TRecord | undefined)[];
      if (!row) throw new Error(`${this.config.table} row ${model.id} is gone`);
      return this.toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: `Update${this.config.name}` });
    }
  }

  async deleteByIdentityId(identityId: string): Promise<TModel | null> {
    if (!isUuidV4(identityId)) return null;
    try {
      const [row] = (await this.connection
        .writer()(this.config.table)
        .where({ identityId })
        .delete()
        .returning("*")) as TRecord[];
      return row ? this.toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: `Delete${this.config.name}` });
    }
  }

  async findTrustedIps(identityId: string): Promise<TTrustedIp[] | null> {
    if (!isUuidV4(identityId)) return null;
    try {
      const row = (await this.connection
        .reader({ readFrom: ReadFrom.Primary })(this.config.table)
        .where({ identityId })
        .first("accessTokenTrustedIps")) as { accessTokenTrustedIps: TTrustedIp[] | null } | undefined;
      return row?.accessTokenTrustedIps ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: `Find${this.config.name}TrustedIps` });
    }
  }

  protected toModel(row: TRecord): TModel {
    const record = { ...row } as Record<string, unknown>;
    NUMERIC_COLUMNS.forEach((column) => {
      record[column] = Number(record[column]);
    });
    if (this.config.withoutAccessTokenPeriod) record.accessTokenPeriod = 0;
    return this.config.restore(record as TRecord);
  }

  private toColumns(record: Partial<TRecord>): Record<string, unknown> {
    const columns = { ...record } as Record<string, unknown>;
    if (this.config.withoutAccessTokenPeriod) delete columns.accessTokenPeriod;
    const jsonColumns: (keyof TRecord)[] = ["accessTokenTrustedIps", ...(this.config.jsonColumns ?? [])];
    jsonColumns.forEach((column) => {
      const key = column as string;
      if (key in columns && columns[key] !== null) columns[key] = JSON.stringify(columns[key] ?? []);
    });
    return columns;
  }
}
