import knex from "knex";
import { describe, expect, test, vi } from "vitest";

import { TableName } from "@app/db/schemas";

import { countCertManagerRowsInOrgTree } from "./cert-manager-resource-limit-fns";

const countDb = (used: number) => {
  const db = knex({ client: "pg" });
  vi.spyOn(db.client, "acquireConnection").mockResolvedValue({});
  vi.spyOn(db.client, "releaseConnection").mockResolvedValue(undefined);
  const query = vi.spyOn(db.client, "query").mockImplementation(async (_connection, statement) => ({
    ...(statement as object),
    response: { rows: [{ count: String(used) }], command: "SELECT" }
  }));
  const statement = () => query.mock.calls[0][1] as { sql: string; bindings: unknown[] };
  return { db, sql: () => statement().sql, bindings: () => statement().bindings };
};

describe("countCertManagerRowsInOrgTree", () => {
  test("leaves the source project out of the count when one is given", async () => {
    const { db, sql, bindings } = countDb(4);

    const used = await countCertManagerRowsInOrgTree(db, TableName.PkiCertificatePolicy, "org-1", "source-project");

    expect(used).toBe(4);
    expect(sql()).toContain('not "projectId" = ?');
    expect(bindings()).toContain("source-project");
    expect(bindings()).toContain("org-1");
  });

  test("counts every certificate manager project in the org tree when no project is excluded", async () => {
    const { db, sql, bindings } = countDb(4);

    await countCertManagerRowsInOrgTree(db, TableName.PkiCertificatePolicy, "org-1");

    expect(sql()).not.toContain('not "projectId"');
    expect(bindings()).not.toContain("source-project");
    expect(bindings()).toContain("org-1");
  });
});
