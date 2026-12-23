import pg, { QueryResultRow } from "pg";

// These queries name pg_catalog explicitly, since a temporary table or view the user creates would otherwise
// shadow a catalog of the same name. They select plain catalog columns and build everything else in TypeScript.
// A computed value (CASE, json_build_object, a scalar subquery, unnest) has no source column, so an account that
// shows only listed columns gets it back masked from the gateway.

// The gateway's exact row limit wording. A prefix alone isn't enough, since the user's SQL can RAISE any text.
export const GATEWAY_ROW_LIMIT_NOTICE =
  /^Infisical: returned \d{1,10} (rows and held back the rest|of \d{1,20} rows) \(Max Rows Returned\)$/;

const MAX_METADATA_ROWS = 10_000;

// Max Rows Returned caps metadata queries too, which would drop a schema's last tables or a wide table's last
// columns. When the gateway reports it held rows back, read the rest in pages of the size it let through.
export const queryAllRows = async <T extends QueryResultRow>(
  client: pg.Client,
  query: { text: string; values: unknown[] },
  orderBy: string
): Promise<T[]> => {
  let isLimited = false;
  const onNotice = (notice: { message?: string }) => {
    if (notice.message && GATEWAY_ROW_LIMIT_NOTICE.test(notice.message)) isLimited = true;
  };
  client.on("notice", onNotice);
  try {
    const { rows } = await client.query<T>(query.text, query.values);
    if (!isLimited || rows.length === 0) return rows;
    const pageSize = rows.length;
    for (let offset = pageSize; offset < MAX_METADATA_ROWS; offset += pageSize) {
      // eslint-disable-next-line no-await-in-loop
      const { rows: page } = await client.query<T>(
        `SELECT * FROM (${query.text}) page ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${offset}`,
        query.values
      );
      rows.push(...page);
      if (page.length < pageSize) break;
    }
    return rows;
  } finally {
    client.off("notice", onNotice);
  }
};

export const getSchemasQuery = () => ({
  text: `
    SELECT nspname AS name
    FROM pg_catalog.pg_namespace
    WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND nspname NOT LIKE 'pg_temp_%'
      AND nspname NOT LIKE 'pg_toast_temp_%'
    ORDER BY nspname
  `,
  values: [] as string[]
});

export const getTablesQuery = (schema: string) => ({
  text: `
    SELECT c.relname AS name, c.relkind
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1
      AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
    ORDER BY c.relname
  `,
  values: [schema]
});

const TABLE_TYPES: Record<string, string> = {
  r: "table",
  v: "view",
  m: "materialized_view",
  f: "foreign_table",
  p: "partitioned_table"
};

export const toTables = (rows: { name: string; relkind: string }[]) =>
  rows.map((row) => ({ name: row.name, tableType: TABLE_TYPES[row.relkind] ?? "other" }));

export const getTableListQuery = (schema: string, limit: number) => ({
  text: `
    SELECT n.nspname AS "schemaName", c.relname AS "tableName"
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'v', 'm', 'f', 'p')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'crdb_internal', 'pg_extension')
      AND n.nspname NOT LIKE 'pg_temp_%'
      AND n.nspname NOT LIKE 'pg_toast_temp_%'
    ORDER BY n.nspname <> $1, n.nspname, c.relname
    LIMIT $2
  `,
  values: [schema, limit] as unknown[]
});

export const TABLE_LIST_ORDER = `"schemaName" <> $1, "schemaName", "tableName"`;

export const getColumnsForTablesQuery = (tables: { schemaName: string; tableName: string }[], limit: number) => ({
  text: `
    SELECT n.nspname AS "schemaName", c.relname AS "tableName", a.attname AS name, t.typname AS type, a.attnum
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE (n.nspname, c.relname) IN (SELECT unnest($1::text[]), unnest($2::text[]))
      AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY n.nspname, c.relname, a.attnum
    LIMIT $3
  `,
  values: [tables.map((t) => t.schemaName), tables.map((t) => t.tableName), limit] as unknown[]
});

export const COLUMNS_FOR_TABLES_ORDER = `"schemaName", "tableName", attnum`;

export const getTableColumnsQuery = (schema: string, table: string) => ({
  text: `
    SELECT a.attrelid, a.attnum, a.attname, a.attndims, a.attnotnull, a.attidentity,
      t.typname, t.typlen, bt.typname AS elemtypname
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_catalog.pg_type bt ON bt.oid = t.typelem
    WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attnum
  `,
  values: [schema, table]
});

export const getTableConstraintsQuery = (schema: string, table: string) => ({
  text: `
    SELECT con.conname, con.contype, con.conkey, con.confkey, con.confrelid, tn.nspname, tc.relname
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_class tc ON tc.oid = con.confrelid
    LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
    WHERE n.nspname = $1 AND c.relname = $2 AND con.contype IN ('p', 'f')
    ORDER BY con.conname
  `,
  values: [schema, table]
});

export const getColumnNamesQuery = (relationIds: string[]) => ({
  text: `
    SELECT a.attrelid, a.attnum, a.attname
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attrelid, a.attnum
  `,
  values: [relationIds]
});

// The explorer's type parser returns every value as a string, booleans as "true" or "false".
export type TColumnRow = {
  attrelid: number | string;
  attnum: number | string;
  attname: string;
  attndims: number | string;
  attnotnull: boolean | string;
  attidentity: string;
  typname: string;
  typlen: number | string;
  elemtypname: string | null;
};

// node-pg returns int2[] parsed, but a client with its own type parsers may hand back the text form.
type TSmallintArray = number[] | string | null;

export type TConstraintRow = {
  conname: string;
  contype: string;
  conkey: TSmallintArray;
  confkey: TSmallintArray;
  confrelid: number | string;
  nspname: string | null;
  relname: string | null;
};

export type TColumnNameRow = { attrelid: number | string; attnum: number | string; attname: string };

const IDENTITY_GENERATION: Record<string, string> = { a: "ALWAYS", d: "BY DEFAULT" };

const toAttnums = (value: TSmallintArray): number[] => {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(Number);
  return value.replace(/[{}]/g, "").split(",").filter(Boolean).map(Number);
};

export const toColumns = (rows: TColumnRow[]) =>
  rows.map((row) => ({
    name: row.attname,
    type:
      (Number(row.attndims) > 0 || Number(row.typlen) === -1) && row.elemtypname ? `${row.elemtypname}[]` : row.typname,
    nullable: !(row.attnotnull === true || row.attnotnull === "true"),
    identityGeneration: IDENTITY_GENERATION[row.attidentity] ?? null
  }));

export const toTableDetail = (
  columns: TColumnRow[],
  constraints: TConstraintRow[],
  targetColumnNames: TColumnNameRow[]
) => {
  const tableId = columns.length ? String(columns[0].attrelid) : "";
  const names = new Map<string, string>();
  [...columns, ...targetColumnNames].forEach((row) => names.set(`${String(row.attrelid)}:${row.attnum}`, row.attname));
  const resolve = (relationId: string, attnums: TSmallintArray) =>
    toAttnums(attnums).map((attnum) => names.get(`${relationId}:${attnum}`) ?? "");

  return {
    columns: toColumns(columns),
    primaryKeys: constraints.filter((con) => con.contype === "p").flatMap((con) => resolve(tableId, con.conkey)),
    foreignKeys: constraints
      .filter((con) => con.contype === "f")
      .map((con) => ({
        constraintName: con.conname,
        columns: resolve(tableId, con.conkey),
        targetSchema: con.nspname ?? "",
        targetTable: con.relname ?? "",
        targetColumns: resolve(String(con.confrelid), con.confkey)
      }))
  };
};
