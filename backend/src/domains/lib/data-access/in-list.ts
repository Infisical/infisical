import { Knex } from "knex";

// `column = ANY(?)` binds the whole list as one parameter. `whereIn` binds one per id, so a list from an org with
// many projects or members would pass Postgres's 65,535 bind limit and fail the query.
export const inList = (knex: Knex, column: string, ids: readonly string[], type: "uuid" | "text") =>
  knex.raw(`?? = ANY(?::${type}[])`, [column, [...ids]]);
