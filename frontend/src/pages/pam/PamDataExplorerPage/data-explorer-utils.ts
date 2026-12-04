import type { ForeignKeyInfo, SchemaInfo } from "./data-explorer-types";
import type { SqlDialect } from "./sql-generation";

// Postgres matches the name exactly and falls back to public, the same way the session's search path resolves it, so
// the sidebar and queries that don't name a schema land in the same place
export function resolveActiveSchema(
  schemas: SchemaInfo[],
  wanted: string,
  dialect: SqlDialect
): { name: string | undefined; matched: boolean } {
  const isPostgres = dialect === "postgres";
  const matched = schemas.find((s) =>
    isPostgres ? s.name === wanted : s.name.toLowerCase() === wanted.toLowerCase()
  );
  if (matched) return { name: matched.name, matched: true };
  const fallback = (isPostgres && schemas.find((s) => s.name === "public")) || schemas[0];
  return { name: fallback?.name, matched: false };
}

export function getColumnIndicator(
  colName: string,
  primaryKeys: string[],
  fkMap: Map<string, ForeignKeyInfo>
): { type: "pk" | "fk"; tooltip?: string } | undefined {
  if (primaryKeys.includes(colName)) return { type: "pk" };
  const fk = fkMap.get(colName);
  if (fk) {
    const targetCol = fk.targetColumns[fk.columns.indexOf(colName)] ?? fk.targetColumns[0];
    return { type: "fk", tooltip: `\u2192 ${fk.targetSchema}.${fk.targetTable}(${targetCol})` };
  }
  return undefined;
}
