import snowflake from "snowflake-sdk";

import { executeSnowflakeSql, quoteSnowflakeIdent } from "@app/domains/platform/app-connections/ce/module";

// Unqualified, so it resolves against the database the session already opened
export const SCHEMAS_QUERY = `SELECT SCHEMA_NAME AS "name"
  FROM INFORMATION_SCHEMA.SCHEMATA
  WHERE SCHEMA_NAME <> 'INFORMATION_SCHEMA'
  ORDER BY SCHEMA_NAME`;

export const TABLES_QUERY = `SELECT TABLE_NAME AS "name", TABLE_TYPE AS "tableType"
  FROM INFORMATION_SCHEMA.TABLES
  WHERE TABLE_SCHEMA = ?
  ORDER BY TABLE_NAME`;

export const TABLE_LIST_ORDER = '"rank", "schemaName", "tableName"';

export const tableListQuery = (limit: number) => `SELECT
    TABLE_SCHEMA AS "schemaName",
    TABLE_NAME AS "tableName",
    IFF(TABLE_SCHEMA = ?, 0, 1) AS "rank"
  FROM INFORMATION_SCHEMA.TABLES
  WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA'
  ORDER BY ${TABLE_LIST_ORDER}
  LIMIT ${Math.trunc(limit)}`;

export const COLUMNS_FOR_TABLES_ORDER = '"schemaName", "tableName", "position"';

export const columnsForTablesQuery = (tableCount: number, limit: number) => `SELECT
    TABLE_SCHEMA AS "schemaName",
    TABLE_NAME AS "tableName",
    COLUMN_NAME AS "name",
    DATA_TYPE AS "type",
    ORDINAL_POSITION AS "position"
  FROM INFORMATION_SCHEMA.COLUMNS
  WHERE (TABLE_SCHEMA, TABLE_NAME) IN (${Array.from({ length: tableCount }, () => "(?, ?)").join(", ")})
  ORDER BY ${COLUMNS_FOR_TABLES_ORDER}
  LIMIT ${Math.trunc(limit)}`;

export const COLUMNS_QUERY = `SELECT
    COLUMN_NAME AS "name",
    DATA_TYPE AS "type",
    IS_NULLABLE AS "isNullable",
    IDENTITY_GENERATION AS "identityGeneration",
    ORDINAL_POSITION AS "position"
  FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
  ORDER BY ORDINAL_POSITION`;

const MAX_METADATA_ROWS = 10_000;

// Max Rows Returned caps the explorer's metadata queries too, which would drop a schema's last tables or a wide
// table's last columns. The driver doesn't say whether the gateway held rows back, so a result as long as the cap
// is read on in pages of that size.
export const executeAllSnowflakeRows = async <TRow>(
  client: snowflake.Connection,
  sqlText: string,
  binds: snowflake.Binds,
  orderBy: string,
  maxRowsReturned?: number | null
): Promise<TRow[]> => {
  const rows = await executeSnowflakeSql<TRow>(client, sqlText, binds);
  if (!maxRowsReturned || rows.length < maxRowsReturned) return rows;
  for (let offset = maxRowsReturned; offset < MAX_METADATA_ROWS; offset += maxRowsReturned) {
    // eslint-disable-next-line no-await-in-loop
    const page = await executeSnowflakeSql<TRow>(
      client,
      `SELECT * FROM (${sqlText}) ORDER BY ${orderBy} LIMIT ${maxRowsReturned} OFFSET ${offset}`,
      binds
    );
    rows.push(...page);
    if (page.length < maxRowsReturned) break;
  }
  return rows;
};

// Snowflake has no KEY_COLUMN_USAGE view, so keys come from SHOW, which takes an identifier not a bind
export const showPrimaryKeysQuery = (schema: string, table: string) =>
  `SHOW PRIMARY KEYS IN TABLE ${quoteSnowflakeIdent(schema)}.${quoteSnowflakeIdent(table)}`;

export const showImportedKeysQuery = (schema: string, table: string) =>
  `SHOW IMPORTED KEYS IN TABLE ${quoteSnowflakeIdent(schema)}.${quoteSnowflakeIdent(table)}`;

type TShowKeyRow = Record<string, unknown>;

const readCell = (row: TShowKeyRow, key: string): string => {
  const value = row[key] ?? row[key.toUpperCase()];
  return typeof value === "string" ? value : String(value ?? "");
};

const readSequence = (row: TShowKeyRow): number => {
  const value = row.key_sequence ?? row.KEY_SEQUENCE;
  return Number(value ?? 0);
};

// SHOW can't be paged, so a key with as many columns as Max Rows Returned may be missing some, and editing a row
// by part of its key would change others too. Such a table is treated as having no key, which makes it read-only.
export const toPrimaryKeys = (rows: TShowKeyRow[], maxRowsReturned?: number | null): string[] => {
  if (maxRowsReturned && rows.length >= maxRowsReturned) return [];
  return [...rows]
    .sort((a, b) => readSequence(a) - readSequence(b))
    .map((row) => readCell(row, "column_name"))
    .filter(Boolean);
};

export type TForeignKey = {
  constraintName: string;
  columns: string[];
  targetSchema: string;
  targetTable: string;
  targetColumns: string[];
};

export const toForeignKeys = (rows: TShowKeyRow[]): TForeignKey[] => {
  const byConstraint = new Map<string, TForeignKey>();

  for (const row of [...rows].sort((a, b) => readSequence(a) - readSequence(b))) {
    const constraintName = readCell(row, "fk_name");
    const existing = byConstraint.get(constraintName);
    const foreignKey = existing ?? {
      constraintName,
      columns: [],
      targetSchema: readCell(row, "pk_schema_name"),
      targetTable: readCell(row, "pk_table_name"),
      targetColumns: []
    };

    foreignKey.columns.push(readCell(row, "fk_column_name"));
    foreignKey.targetColumns.push(readCell(row, "pk_column_name"));
    if (!existing) byConstraint.set(constraintName, foreignKey);
  }

  return [...byConstraint.values()];
};

export type TColumnRow = {
  name: string;
  type: string;
  isNullable: string;
  identityGeneration: string | null;
};

export const toColumns = (rows: TColumnRow[]) =>
  rows.map((row) => ({
    name: row.name,
    type: row.type,
    nullable: row.isNullable?.toUpperCase() === "YES",
    identityGeneration: row.identityGeneration || null
  }));
