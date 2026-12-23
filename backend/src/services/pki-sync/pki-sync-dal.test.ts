import knex from "knex";
import { describe, expect, test, vi } from "vitest";

import { TDbClient } from "@app/db";

import { pkiSyncDALFactory } from "./pki-sync-dal";
import { PkiSyncStatus } from "./pki-sync-enums";

const SYNC_ID = "00000000-0000-4000-8000-000000000001";

const captureRecord = async (
  expected?: Parameters<ReturnType<typeof pkiSyncDALFactory>["recordHealthCheckOutcome"]>[3]
) => {
  const db = knex({ client: "pg" });
  const client = db.client as {
    acquireConnection: () => Promise<unknown>;
    releaseConnection: (connection: unknown) => Promise<unknown>;
    query: (connection: unknown, statement: unknown) => Promise<unknown>;
  };
  vi.spyOn(client, "acquireConnection").mockResolvedValue({});
  vi.spyOn(client, "releaseConnection").mockResolvedValue(undefined);
  const query = vi.spyOn(client, "query").mockImplementation(async (_connection, statement) => ({
    ...(statement as object),
    response: { rows: [], rowCount: 0, command: "UPDATE" }
  }));
  await pkiSyncDALFactory(db as unknown as TDbClient).recordHealthCheckOutcome(
    SYNC_ID,
    { status: PkiSyncStatus.Failed, message: "exit 3", ranAt: new Date("2026-12-22T00:00:00.000Z") },
    undefined,
    expected
  );
  await db.destroy();
  return query.mock.calls[0][1] as { sql: string; bindings: unknown[] };
};

describe("pkiSyncDAL.recordHealthCheckOutcome", () => {
  test("writes only while the connection, command and destination read at the start still match", async () => {
    const destinationConfig = { host: "10.0.0.5", path: "/etc/ssl" };
    const statement = await captureRecord({ connectionId: "conn-1", command: "test -d /config", destinationConfig });

    expect(statement.sql).toContain(`"syncOptions" ->> 'healthCheckCommand') IS NOT NULL`);
    expect(statement.sql).toContain(`"connectionId" = ?`);
    expect(statement.sql).toContain(`"syncOptions" ->> 'healthCheckCommand') = ?`);
    expect(statement.sql).toContain(`"destinationConfig" = ?::jsonb`);
    expect(statement.bindings).toEqual(
      expect.arrayContaining([SYNC_ID, "conn-1", "test -d /config", JSON.stringify(destinationConfig)])
    );
  });

  test("adds no expectation predicates when none are given", async () => {
    const statement = await captureRecord();

    expect(statement.sql).not.toContain(`"connectionId" = ?`);
    expect(statement.sql).not.toContain("?::jsonb");
  });
});
