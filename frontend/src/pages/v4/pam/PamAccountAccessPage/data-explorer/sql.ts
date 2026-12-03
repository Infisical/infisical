export type SqlDialect = "postgres" | "mysql" | "snowflake" | "clickhouse" | "mssql";

export type ColumnTypes = Record<string, string>;

export const supportsRowEditing = (dialect: SqlDialect) => dialect !== "clickhouse";

const assertRowEditingSupported = (dialect: SqlDialect) => {
  if (supportsRowEditing(dialect)) return;
  throw new Error(
    "ClickHouse rows can't be edited from the grid. Use the SQL editor with ALTER TABLE ... UPDATE or DELETE FROM."
  );
};

const quoteIdent = (name: string, dialect: SqlDialect) => {
  if (dialect === "mysql") return `\`${name.replace(/`/g, "``")}\``;
  if (dialect === "mssql") return `[${name.replaceAll("]", "]]")}]`;
  return `"${name.replace(/"/g, '""')}"`;
};

const MSSQL_TEXT_TYPES = new Set([
  "char",
  "varchar",
  "nchar",
  "nvarchar",
  "text",
  "ntext",
  "xml",
  "sysname"
]);
const MSSQL_BINARY_TYPES = new Set([
  "binary",
  "varbinary",
  "image",
  "timestamp",
  "rowversion",
  "hierarchyid"
]);
const MSSQL_NON_UNICODE_TYPES = new Set(["char", "varchar", "text"]);
const MSSQL_SOURCE_ALIAS = "[__src]";

const baseType = (type: string) => type.split("(")[0].trim().toLowerCase();

const isAscii = (text: string) => [...text].every((char) => char.charCodeAt(0) < 128);

const isHexLiteral = (text: string) => /^0x[0-9a-f]*$/i.test(text);

// T-SQL drops a backslash that ends a line inside a string literal, so the literal is split after each one
const splitAfterLineEndingBackslashes = (text: string) => {
  const parts: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\\" && (text[index + 1] === "\n" || text[index + 1] === "\r")) {
      parts.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
};

// The first part is cast to max, or + would truncate the joined value at 4,000 or 8,000 characters
const mssqlStringLiteral = (text: string, unicode: boolean) => {
  const prefix = unicode ? "N" : "";
  const [first, ...rest] = splitAfterLineEndingBackslashes(text).map(
    (part) => `${prefix}'${part.replaceAll("'", "''")}'`
  );
  if (rest.length === 0) return first;
  return [`CAST(${first} AS ${unicode ? "nvarchar" : "varchar"}(max))`, ...rest].join(" + ");
};

const quoteLiteral = (value: unknown, dialect: SqlDialect, columnType?: string): string => {
  if (dialect === "mssql" && columnType) {
    const type = baseType(columnType);
    // SQL Server silently converts '' to 0, 1900-01-01 or false for non-text columns
    if (value === "" && !MSSQL_TEXT_TYPES.has(type)) return "NULL";
    if (MSSQL_BINARY_TYPES.has(type) && typeof value === "string" && isHexLiteral(value))
      return value;
    // N'' makes SQL Server convert a varchar column, so seeks become scans; only ASCII survives every code page unprefixed
    if (MSSQL_NON_UNICODE_TYPES.has(type) && typeof value === "string" && isAscii(value))
      return mssqlStringLiteral(value, false);
  }
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") {
    if (dialect === "mssql") return value ? "1" : "0";
    return value ? "TRUE" : "FALSE";
  }
  const text = String(value);
  if (dialect === "mssql") return mssqlStringLiteral(text, true);
  if (dialect === "postgres" && text.includes("'") && !text.includes("$")) return `$$${text}$$`;
  const escaped =
    dialect === "postgres"
      ? text.replace(/'/g, "''")
      : text.replace(/\\/g, "\\\\").replace(/'/g, "''");
  return `'${escaped}'`;
};

export type FilterOperator =
  | "="
  | "<>"
  | ">"
  | "<"
  | ">="
  | "<="
  | "LIKE"
  | "ILIKE"
  | "IS NULL"
  | "IS NOT NULL"
  | "IN";

export type FilterCondition = { column: string; operator: FilterOperator; value: string };

export type SortCondition = { column: string; direction: "ASC" | "DESC" };

export const supportsIlike = (dialect: SqlDialect) => dialect !== "mysql" && dialect !== "mssql";

const tableName = (schema: string, table: string, dialect: SqlDialect) =>
  `${quoteIdent(schema, dialect)}.${quoteIdent(table, dialect)}`;

const whereClause = (
  filters: FilterCondition[],
  dialect: SqlDialect,
  columnTypes?: ColumnTypes
) => {
  if (filters.length === 0) return "";
  const conditions = filters.map(({ column, operator, value }) => {
    const target = quoteIdent(column, dialect);
    const type = columnTypes?.[column];
    if (operator === "IS NULL" || operator === "IS NOT NULL") return `${target} ${operator}`;
    if (operator === "IN")
      return `${target} IN (${value
        .split(",")
        .map((item) => quoteLiteral(item.trim(), dialect, type))
        .join(", ")})`;
    if (operator === "ILIKE" && !supportsIlike(dialect))
      return `${target} LIKE ${quoteLiteral(value, dialect, type)}`;
    return `${target} ${operator} ${quoteLiteral(value, dialect, type)}`;
  });
  return ` WHERE ${conditions.join(" AND ")}`;
};

const orderByClause = (sorts: SortCondition[], dialect: SqlDialect, qualifier = "") =>
  sorts.length === 0
    ? ""
    : ` ORDER BY ${sorts.map((sort) => `${qualifier}${quoteIdent(sort.column, dialect)} ${sort.direction}`).join(", ")}`;

const matchClause = (
  match: Record<string, unknown>,
  dialect: SqlDialect,
  columnTypes?: ColumnTypes
) =>
  Object.entries(match)
    .map(
      ([column, value]) =>
        `${quoteIdent(column, dialect)} = ${quoteLiteral(value, dialect, columnTypes?.[column])}`
    )
    .join(" AND ");

// The driver decodes decimal and money into floating point and drops datetimeoffset's offset, so the grid reads them as text
const mssqlSelectList = (columns: { name: string; type: string }[]) => {
  if (columns.length === 0) return "*";
  return columns
    .map(({ name, type }) => {
      const id = quoteIdent(name, "mssql");
      const source = `${MSSQL_SOURCE_ALIAS}.${id}`;
      const base = baseType(type);
      if (base === "money" || base === "smallmoney")
        return `CONVERT(varchar(32), ${source}, 2) AS ${id}`;
      if (base === "decimal" || base === "numeric")
        return `CONVERT(varchar(64), ${source}) AS ${id}`;
      if (base === "datetimeoffset") return `CONVERT(varchar(34), ${source}, 121) AS ${id}`;
      if (base === "xml") return `CONVERT(nvarchar(max), ${source}) AS ${id}`;
      return source;
    })
    .join(", ");
};

export const buildSelectQuery = ({
  schema,
  table,
  filters,
  sorts,
  limit,
  offset,
  primaryKeys,
  columns,
  dialect
}: {
  schema: string;
  table: string;
  filters: FilterCondition[];
  sorts: SortCondition[];
  limit: number;
  offset: number;
  primaryKeys: string[];
  columns: { name: string; type: string }[];
  dialect: SqlDialect;
}) => {
  const order =
    sorts.length > 0 ? sorts : primaryKeys.map((column) => ({ column, direction: "ASC" as const }));
  const where = whereClause(
    filters,
    dialect,
    Object.fromEntries(columns.map(({ name, type }) => [name, type]))
  );
  if (dialect === "mssql") {
    // Qualified so a sort on a converted column uses the real column, not its varchar alias; OFFSET needs an ORDER BY
    const orderBy =
      orderByClause(order, dialect, `${MSSQL_SOURCE_ALIAS}.`) || " ORDER BY (SELECT NULL)";
    return `SELECT ${mssqlSelectList(columns)} FROM ${tableName(schema, table, dialect)} AS ${MSSQL_SOURCE_ALIAS}${where}${orderBy} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`;
  }
  return `SELECT * FROM ${tableName(schema, table, dialect)}${where}${orderByClause(order, dialect)} LIMIT ${limit} OFFSET ${offset}`;
};

export const buildCountQuery = ({
  schema,
  table,
  filters,
  columnTypes,
  dialect
}: {
  schema: string;
  table: string;
  filters: FilterCondition[];
  columnTypes?: ColumnTypes;
  dialect: SqlDialect;
}) =>
  `SELECT ${dialect === "mssql" ? "COUNT_BIG(*)" : "COUNT(*)"} AS ${quoteIdent("count", dialect)} FROM ${tableName(schema, table, dialect)}${whereClause(filters, dialect, columnTypes)}`;

export const buildInsertQuery = ({
  schema,
  table,
  row,
  columnTypes,
  dialect
}: {
  schema: string;
  table: string;
  row: Record<string, unknown>;
  columnTypes?: ColumnTypes;
  dialect: SqlDialect;
}) => {
  assertRowEditingSupported(dialect);
  const target = tableName(schema, table, dialect);
  const entries = Object.entries(row).filter(([, value]) => value !== undefined && value !== "");
  if (entries.length === 0) {
    if (dialect === "mysql") return `INSERT INTO ${target} () VALUES ()`;
    if (dialect === "mssql") return `INSERT INTO ${target} DEFAULT VALUES`;
    if (dialect === "snowflake")
      throw new Error("Snowflake cannot insert a row with no values. Fill in at least one column.");
    return `INSERT INTO ${target} DEFAULT VALUES RETURNING *`;
  }
  const columns = entries.map(([column]) => quoteIdent(column, dialect)).join(", ");
  const values = entries
    .map(([column, value]) => quoteLiteral(value, dialect, columnTypes?.[column]))
    .join(", ");
  const insert = `INSERT INTO ${target} (${columns}) VALUES (${values})`;
  return dialect === "postgres" ? `${insert} RETURNING *` : insert;
};

export const buildUpdateQuery = ({
  schema,
  table,
  changes,
  primaryKeyMatch,
  columnTypes,
  dialect
}: {
  schema: string;
  table: string;
  changes: Record<string, unknown>;
  primaryKeyMatch: Record<string, unknown>;
  columnTypes?: ColumnTypes;
  dialect: SqlDialect;
}) => {
  assertRowEditingSupported(dialect);
  if (Object.keys(primaryKeyMatch).length === 0)
    throw new Error("UPDATE requires at least one primary key condition");
  const sets = Object.entries(changes)
    .map(
      ([column, value]) =>
        `${quoteIdent(column, dialect)} = ${quoteLiteral(value, dialect, columnTypes?.[column])}`
    )
    .join(", ");
  const update = `UPDATE ${tableName(schema, table, dialect)} SET ${sets} WHERE ${matchClause(primaryKeyMatch, dialect, columnTypes)}`;
  return dialect === "postgres" ? `${update} RETURNING *` : update;
};

export const buildDeleteQuery = ({
  schema,
  table,
  primaryKeyMatch,
  columnTypes,
  dialect
}: {
  schema: string;
  table: string;
  primaryKeyMatch: Record<string, unknown>;
  columnTypes?: ColumnTypes;
  dialect: SqlDialect;
}) => {
  assertRowEditingSupported(dialect);
  if (Object.keys(primaryKeyMatch).length === 0)
    throw new Error("DELETE requires at least one primary key condition");
  return `DELETE FROM ${tableName(schema, table, dialect)} WHERE ${matchClause(primaryKeyMatch, dialect, columnTypes)}`;
};

export const wrapInTransaction = (statements: string[], dialect: SqlDialect) => {
  const body = `${statements.join(";\n")};`;
  // TRY/CATCH stops a failed statement from reaching COMMIT; XACT_ABORT rolls back when a timeout cancels the batch
  if (dialect === "mssql")
    return `SET XACT_ABORT ON;\nBEGIN TRY\nBEGIN TRANSACTION;\n${body}\nCOMMIT TRANSACTION;\nEND TRY\nBEGIN CATCH\nIF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;\nTHROW;\nEND CATCH`;
  return `BEGIN;\n${body}\nCOMMIT;`;
};
