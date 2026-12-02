import { describe, expect, test } from "vitest";

import { resolveActiveSchema } from "./data-explorer-utils";

const schemas = (...names: string[]) => names.map((name) => ({ name }));

describe("resolveActiveSchema", () => {
  test("opens the account's default schema when the database has it", () => {
    expect(resolveActiveSchema(schemas("analytics", "public"), "analytics", "postgres")).toEqual({
      name: "analytics",
      matched: true
    });
  });

  test("falls back to public on Postgres, not the first schema alphabetically", () => {
    expect(
      resolveActiveSchema(schemas("audit", "public", "reporting"), "missing", "postgres")
    ).toEqual({
      name: "public",
      matched: false
    });
  });

  test("treats a name that only differs in case as missing on Postgres, as the search path does", () => {
    expect(resolveActiveSchema(schemas("analytics", "public"), "Analytics", "postgres")).toEqual({
      name: "public",
      matched: false
    });
  });

  test("falls back to the first schema when a Postgres database has no public schema", () => {
    expect(resolveActiveSchema(schemas("audit", "reporting"), "missing", "postgres")).toEqual({
      name: "audit",
      matched: false
    });
  });

  test("keeps ignoring case for other dialects", () => {
    expect(resolveActiveSchema(schemas("ANALYTICS", "PUBLIC"), "analytics", "snowflake")).toEqual({
      name: "ANALYTICS",
      matched: true
    });
    expect(resolveActiveSchema(schemas("ANALYTICS", "PUBLIC"), "missing", "snowflake")).toEqual({
      name: "ANALYTICS",
      matched: false
    });
  });

  test("returns no schema when the database lists none", () => {
    expect(resolveActiveSchema([], "analytics", "postgres")).toEqual({
      name: undefined,
      matched: false
    });
  });
});
