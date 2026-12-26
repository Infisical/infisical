import knex, { Knex } from "knex";

import { TDbClient } from "@app/db";

// A db double that records the SQL each awaited query would run. It answers the nth query with responses[n] (or no
// rows past the end), or with whatever a function returns for the query's SQL.
export const recordDalQueries = (responses: unknown[][] | ((sql: string) => unknown[])) => {
  const rowsFor = (sql: string, index: number) =>
    typeof responses === "function" ? responses(sql) : (responses[index] ?? []);
  const builder = knex({ client: "pg" });
  const queries: { sql: string; bindings: readonly unknown[] }[] = [];

  const record = (query: Knex.QueryBuilder) =>
    Object.assign(query, {
      then: (resolve: (rows: unknown[]) => void) => {
        const { sql, bindings } = query.toSQL();
        queries.push({ sql, bindings });
        resolve(rowsFor(sql, queries.length - 1));
      }
    });

  const reader = Object.assign(((table: string) => record(builder(table))) as unknown as Knex, {
    raw: builder.raw.bind(builder),
    ref: builder.ref.bind(builder),
    count: (column: string) => record(builder.queryBuilder().count(column)),
    select: (columns: string[]) => record(builder.queryBuilder().select(columns))
  });

  const db = Object.assign(reader, { replicaNode: () => reader }) as unknown as TDbClient;
  return { db, queries };
};
