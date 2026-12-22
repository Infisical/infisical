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
// A table whose rows are cached with their ciphertext passes `afterSave` to drop the cached copy: readers would
// otherwise keep getting values the retiring root key wrote.
export class RootKeyValueTable implements TRootKeyReencryptor {
  constructor(
    private readonly connection: TStoreConnection,
    readonly table: TableName,
    private readonly columns: readonly string[],
    private readonly afterSave?: () => Promise<void>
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
    let saved: boolean;
    try {
      const query = this.connection.writer()(this.table).where({ id });
      Object.entries(current).forEach(([column, value]) => {
        void query.where(column, value);
      });
      saved = (await query.update(next as never)) > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: `Save re-encrypted ${this.table} row` });
    }
    if (saved) await this.afterSave?.();
    return saved;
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

// KMS Core's own tables, then two it re-encrypts for services that are not domains yet. For those two it writes only
// the encrypted column, as it does for the key columns on organizations and projects; their owners register their
// own once they become domains.
export const kmsCoreRootKeyValueTables = (connection: TStoreConnection): RootKeyValueTable[] => [
  new RootKeyValueTable(connection, TableName.InternalKms, ["encryptedKey"]),
  new RootKeyValueTable(connection, TableName.InternalKmsKeyVersion, ["encryptedKey"]),
  new RootKeyValueTable(connection, TableName.KmsLegacyEncryptionKey, ["encryptedKeySnapshot"]),
  new RootKeyValueTable(connection, TableName.SecretSharing, ["encryptedSecret"]),
  new RootKeyValueTable(connection, TableName.SmtpOAuthRefreshToken, ["encryptedRefreshToken"])
];
