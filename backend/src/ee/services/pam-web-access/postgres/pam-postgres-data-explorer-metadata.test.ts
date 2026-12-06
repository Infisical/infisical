import { describe, expect, test } from "vitest";

import { TColumnRow, toTableDetail, toTables } from "./pam-postgres-data-explorer-metadata";

const column = (attnum: number, attname: string, extra: Partial<TColumnRow> = {}): TColumnRow => ({
  attrelid: 100,
  attnum,
  attname,
  attndims: 0,
  attnotnull: false,
  attidentity: "",
  typname: "text",
  typlen: -1,
  elemtypname: null,
  ...extra
});

describe("toTables", () => {
  test("names each relkind the way the explorer expects", () => {
    expect(
      toTables([
        { name: "a", relkind: "r" },
        { name: "b", relkind: "p" },
        { name: "c", relkind: "x" }
      ])
    ).toEqual([
      { name: "a", tableType: "table" },
      { name: "b", tableType: "partitioned_table" },
      { name: "c", tableType: "other" }
    ]);
  });
});

describe("toTableDetail", () => {
  const columns = [
    column(1, "id", { typname: "int8", typlen: 8, attnotnull: true, attidentity: "a" }),
    column(2, "org_id", { typname: "uuid", typlen: 16 }),
    column(3, "tags", { typname: "_text", elemtypname: "text" }),
    column(4, "parent_id", { typname: "int8", typlen: 8, attidentity: "d" })
  ];

  test("builds columns, keys and foreign keys from plain catalog rows", () => {
    const detail = toTableDetail(
      columns,
      [
        { conname: "t_pkey", contype: "p", conkey: [1], confkey: null, confrelid: 0, nspname: null, relname: null },
        {
          conname: "t_org_fk",
          contype: "f",
          conkey: "{2}",
          confkey: "{1}",
          confrelid: "200",
          nspname: "public",
          relname: "orgs"
        },
        {
          conname: "t_parent_fk",
          contype: "f",
          conkey: [4],
          confkey: [1],
          confrelid: 100,
          nspname: "public",
          relname: "t"
        }
      ],
      [{ attrelid: 200, attnum: 1, attname: "uid" }]
    );

    expect(detail.columns).toEqual([
      { name: "id", type: "int8", nullable: false, identityGeneration: "ALWAYS" },
      { name: "org_id", type: "uuid", nullable: true, identityGeneration: null },
      { name: "tags", type: "text[]", nullable: true, identityGeneration: null },
      { name: "parent_id", type: "int8", nullable: true, identityGeneration: "BY DEFAULT" }
    ]);
    expect(detail.primaryKeys).toEqual(["id"]);
    expect(detail.foreignKeys).toEqual([
      {
        constraintName: "t_org_fk",
        columns: ["org_id"],
        targetSchema: "public",
        targetTable: "orgs",
        targetColumns: ["uid"]
      },
      {
        constraintName: "t_parent_fk",
        columns: ["parent_id"],
        targetSchema: "public",
        targetTable: "t",
        targetColumns: ["id"]
      }
    ]);
  });

  test("reads the string values the explorer's type parser returns", () => {
    const detail = toTableDetail(
      [
        column(1, "id", { attnum: "1", attnotnull: "true", typlen: "8", typname: "int8" }),
        column(2, "note", { attnum: "2", attnotnull: "false", attndims: "0" })
      ],
      [{ conname: "t_pkey", contype: "p", conkey: "{1}", confkey: null, confrelid: "0", nspname: null, relname: null }],
      []
    );
    expect(detail.columns.map((col) => col.nullable)).toEqual([false, true]);
    expect(detail.primaryKeys).toEqual(["id"]);
  });

  test("an unknown table has no detail", () => {
    expect(toTableDetail([], [], [])).toEqual({ columns: [], primaryKeys: [], foreignKeys: [] });
  });
});
