import { Knex } from "knex";

import { TableName } from "@app/db/schemas";

// A joined table's columns are selected under a prefix: both tables have id, createdAt and updatedAt.
export const selectJoinedColumns = (knex: Knex, table: TableName, columns: readonly string[], prefix: string) =>
  columns.map((column) => knex.ref(column).withSchema(table).as(`${prefix}${column}`));

/** Splits a joined row into the main table's columns and the prefixed table's, or null when the join matched nothing. */
export const splitJoinedRow = (row: Record<string, unknown>, prefix: string, idColumn = "id") => {
  const main: Record<string, unknown> = {};
  const joined: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith(prefix)) joined[key.slice(prefix.length)] = value;
    else main[key] = value;
  }
  return { main, joined: joined[idColumn] ? joined : null };
};
