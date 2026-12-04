import { Knex } from "knex";

// Binds the list as one parameter. `whereIn` binds one per id and fails past Postgres's 65,535 bind limit.
export const inList = (knex: Knex, column: string, ids: readonly string[], type: "uuid" | "text") =>
  knex.raw(`?? = ANY(?::${type}[])`, [column, [...ids]]);
