import snowflake from "snowflake-sdk";
import { describe, expect, test } from "vitest";

import {
  executeAllSnowflakeRows,
  TABLES_QUERY,
  toColumns,
  toForeignKeys,
  toPrimaryKeys
} from "./pam-snowflake-data-explorer-metadata";

describe("toPrimaryKeys", () => {
  test("orders columns by key sequence", () => {
    expect(
      toPrimaryKeys([
        { column_name: "b", key_sequence: 2 },
        { column_name: "a", key_sequence: 1 }
      ])
    ).toEqual(["a", "b"]);
  });

  test("reads uppercase column names", () => {
    expect(toPrimaryKeys([{ COLUMN_NAME: "ID", KEY_SEQUENCE: 1 }])).toEqual(["ID"]);
  });

  test("no primary key", () => {
    expect(toPrimaryKeys([])).toEqual([]);
  });

  test("drops a key that Max Rows Returned may have cut short", () => {
    const rows = [
      { column_name: "a", key_sequence: 1 },
      { column_name: "b", key_sequence: 2 }
    ];
    expect(toPrimaryKeys(rows.slice(0, 1), 1)).toEqual([]);
    expect(toPrimaryKeys(rows, 3)).toEqual(["a", "b"]);
  });
});

describe("toForeignKeys", () => {
  test("groups a composite key into one constraint, ordered by key sequence", () => {
    expect(
      toForeignKeys([
        {
          fk_name: "FK_ORDER",
          fk_column_name: "tenant_id",
          pk_column_name: "id_tenant",
          pk_schema_name: "PUBLIC",
          pk_table_name: "TENANT",
          key_sequence: 2
        },
        {
          fk_name: "FK_ORDER",
          fk_column_name: "org_id",
          pk_column_name: "id_org",
          pk_schema_name: "PUBLIC",
          pk_table_name: "TENANT",
          key_sequence: 1
        }
      ])
    ).toEqual([
      {
        constraintName: "FK_ORDER",
        columns: ["org_id", "tenant_id"],
        targetColumns: ["id_org", "id_tenant"],
        targetSchema: "PUBLIC",
        targetTable: "TENANT"
      }
    ]);
  });

  test("keeps separate constraints apart", () => {
    const result = toForeignKeys([
      { fk_name: "FK_A", fk_column_name: "a", pk_column_name: "x", pk_schema_name: "S", pk_table_name: "T" },
      { fk_name: "FK_B", fk_column_name: "b", pk_column_name: "y", pk_schema_name: "S", pk_table_name: "U" }
    ]);
    expect(result.map((fk) => fk.constraintName)).toEqual(["FK_A", "FK_B"]);
  });
});

describe("toColumns", () => {
  test("maps nullability and identity generation", () => {
    expect(
      toColumns([
        { name: "id", type: "NUMBER", isNullable: "NO", identityGeneration: "BY DEFAULT" },
        { name: "note", type: "TEXT", isNullable: "YES", identityGeneration: null }
      ])
    ).toEqual([
      { name: "id", type: "NUMBER", nullable: false, identityGeneration: "BY DEFAULT" },
      { name: "note", type: "TEXT", nullable: true, identityGeneration: null }
    ]);
  });
});

describe("executeAllSnowflakeRows", () => {
  const fakeConnection = (all: { name: string }[], cap: number) => {
    const statements: string[] = [];
    const connection = {
      execute: ({
        sqlText,
        complete
      }: {
        sqlText: string;
        complete: (err: undefined, stmt: unknown, rows: { name: string }[]) => void;
      }) => {
        statements.push(sqlText);
        const page = /LIMIT (\d+) OFFSET (\d+)/.exec(sqlText);
        const rows = page ? all.slice(Number(page[2]), Number(page[2]) + Number(page[1])) : all;
        complete(undefined, {}, rows.slice(0, cap));
      }
    };
    return { connection: connection as unknown as snowflake.Connection, statements };
  };

  test("reads on in pages when a result fills the row cap", async () => {
    const all = Array.from({ length: 5 }, (_, i) => ({ name: `T${i}` }));
    const { connection, statements } = fakeConnection(all, 2);

    expect(await executeAllSnowflakeRows(connection, TABLES_QUERY, ["PUBLIC"], '"name"', 2)).toEqual(all);
    expect(statements).toHaveLength(3);
  });

  test("runs once when the result is shorter than the cap or there is none", async () => {
    const { connection, statements } = fakeConnection([{ name: "T0" }], 2);

    await executeAllSnowflakeRows(connection, TABLES_QUERY, ["PUBLIC"], '"name"', 2);
    await executeAllSnowflakeRows(connection, TABLES_QUERY, ["PUBLIC"], '"name"', null);
    expect(statements).toHaveLength(2);
  });
});
