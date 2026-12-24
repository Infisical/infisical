import { describe, expect, test } from "vitest";

import {
  buildSchemaContext,
  formatLookupResult,
  rankTables,
  resolveLookupTables,
  stripSqlFence
} from "./pam-data-explorer-ai-fns";

const column = (schemaName: string, tableName: string, name: string, type = "text") => ({
  schemaName,
  tableName,
  name,
  type
});
const ref = (qualified: string) => {
  const [schemaName, tableName] = qualified.split(".");
  return { schemaName, tableName };
};
const names = (tables: { schemaName: string; tableName: string }[]) =>
  tables.map((t) => `${t.schemaName}.${t.tableName}`);

describe("rankTables", () => {
  test("puts the open table first, then the browsed schema, then other schemas", () => {
    const ranked = rankTables(["billing.invoices", "public.accounts", "public.invoices", "analytics.events"].map(ref), {
      schema: "public",
      openTable: "invoices"
    });
    expect(names(ranked)).toEqual(["public.invoices", "public.accounts", "analytics.events", "billing.invoices"]);
  });
});

describe("buildSchemaContext", () => {
  test("gives ranked tables with columns first and lists the rest by name", () => {
    const { tables, tableNames, truncated } = buildSchemaContext(
      ["public.orders", "erp.hr_employees", "public.users"].map(ref),
      [column("public", "orders", "id", "int4"), column("public", "orders", "status"), column("public", "users", "id")]
    );
    expect(tables).toEqual(["public.orders(id int4, status text)", "public.users(id text)"]);
    expect(tableNames).toEqual(["erp.hr_employees"]);
    expect(truncated).toBe(false);
  });

  test("lists tables past the column budget by name only", () => {
    const ranked = Array.from({ length: 2000 }, (_, i) => ref(`wide.table_${String(i).padStart(4, "0")}`));
    const columns = ranked.map((t) => column(t.schemaName, t.tableName, "a_long_column_name"));
    const { tables, tableNames, truncated } = buildSchemaContext(ranked, columns);
    expect(tables.length).toBeLessThan(2000);
    expect(tableNames[0]).toBe(`wide.table_${String(tables.length).padStart(4, "0")}`);
    expect(truncated).toBe(tables.length + tableNames.length < 2000);
  });
});

describe("resolveLookupTables", () => {
  const all = ["erp.hr_employees", "public.Orders", "public.users", "crm.users"].map(ref);

  test("matches exact, case-insensitive and bare names, and reports unknown ones", () => {
    const { tables, notFound } = resolveLookupTables(["erp.hr_employees", "public.orders", "users", "nope"], all);
    expect(names(tables)).toEqual(["erp.hr_employees", "public.Orders", "public.users", "crm.users"]);
    expect(notFound).toEqual(["nope"]);
  });

  test("formats the lookup result with each table's columns", () => {
    const result = formatLookupResult(
      [ref("erp.hr_employees")],
      [column("erp", "hr_employees", "salary_cents", "bigint")],
      ["nope"]
    );
    expect(result).toContain("erp.hr_employees(salary_cents bigint)");
    expect(result).toContain("nope");
  });
});

describe("stripSqlFence", () => {
  test("removes a Markdown fence", () => {
    expect(stripSqlFence("```sql\nSELECT 1;\n```")).toBe("SELECT 1;");
  });

  test("leaves plain SQL alone", () => {
    expect(stripSqlFence("  SELECT 1;  ")).toBe("SELECT 1;");
  });
});
