import { TableName } from "@app/db/schemas";
import { ReadFrom, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TRootKeyReencryptor, TRootKeyValueRow, TRootKeyValues } from "../services/dependencies";

const PRIMARY = { readFrom: ReadFrom.Primary };

// The job only ever passes back columns it read, the same ones on both sides, so anything else is a bug and must not
// reach the query.
export const assertReencryptedColumns = (
  table: string,
  columns: readonly string[],
  current: TRootKeyValues,
  next: TRootKeyValues
) => {
  const currentColumns = Object.keys(current).sort();
  const nextColumns = Object.keys(next).sort();
  if (
    !currentColumns.length ||
    currentColumns.join() !== nextColumns.join() ||
    currentColumns.some((column) => !columns.includes(column))
  ) {
    throw new Error(
      `Re-encrypting ${table} needs the same known columns before and after, got [${currentColumns.join(", ")}] and [${nextColumns.join(", ")}]`
    );
  }
};

// A table whose root key values sit in fixed columns of rows with a uuid `id`. Walks it by `id`: unique and never
// rewritten, and a row added during the walk is written with the active root key, so it doesn't matter where it lands.
export class RootKeyValueTable implements TRootKeyReencryptor {
  constructor(
    private readonly connection: TStoreConnection,
    readonly table: TableName,
    private readonly columns: readonly string[]
  ) {}

  async findAfter(cursor: string | null, limit: number): Promise<TRootKeyValueRow[]> {
    try {
      const query = this.connection
        .reader(PRIMARY)(this.table)
        .select("id", ...this.columns)
        .orderBy("id")
        .limit(limit);
      if (cursor) void query.where("id", ">", cursor);
      const rows = (await query) as Array<Record<string, unknown>>;
      return rows.map((row) => {
        const values: TRootKeyValues = {};
        this.columns.forEach((column) => {
          const value = row[column];
          if (Buffer.isBuffer(value)) values[column] = value;
        });
        return { id: row.id as string, cursor: row.id as string, values };
      });
    } catch (error) {
      throw new DatabaseError({ error, name: `Find ${this.table} rows to re-encrypt` });
    }
  }

  async saveIfUnchanged(id: string, current: TRootKeyValues, next: TRootKeyValues): Promise<boolean> {
    assertReencryptedColumns(this.table, this.columns, current, next);
    try {
      const query = this.connection.writer()(this.table).where({ id });
      Object.entries(current).forEach(([column, value]) => {
        void query.where(column, value);
      });
      const updated = await query.update(next as never);
      return updated > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: `Save re-encrypted ${this.table} row` });
    }
  }

  async count(): Promise<number> {
    try {
      const row = (await this.connection.reader(PRIMARY)(this.table).count("id as count").first()) as
        | { count: string | number }
        | undefined;
      return Number(row?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: `Count ${this.table} rows` });
    }
  }
}

// KMS Core's own tables. Key material is wrapped by the root key in internal_kms; a rotation copies the material it
// replaces into internal_kms_key_version as it was.
export const kmsCoreRootKeyValueTables = (connection: TStoreConnection): RootKeyValueTable[] => [
  new RootKeyValueTable(connection, TableName.InternalKms, ["encryptedKey"]),
  new RootKeyValueTable(connection, TableName.InternalKmsKeyVersion, ["encryptedKey"]),
  new RootKeyValueTable(connection, TableName.KmsLegacyEncryptionKey, ["encryptedKeySnapshot"])
];
