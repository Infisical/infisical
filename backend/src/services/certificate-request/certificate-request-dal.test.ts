import knex from "knex";
import { vi } from "vitest";

import { TDbClient } from "@app/db";

import { certificateRequestDALFactory } from "./certificate-request-dal";

const REQUEST_ID = "00000000-0000-4000-8000-000000000002";
const RUN_ID = "00000000-0000-4000-8000-0000000000aa";
const STORED_METADATA = `COALESCE(CASE WHEN "metadata" ~ '^\\s*\\{' THEN "metadata"::jsonb END, '{}'::jsonb)`;

// Captures the statement the DAL sends to Postgres. It shows the SQL and its bindings, not how Postgres evaluates them.
const captureSave = async (
  options: Omit<
    Parameters<ReturnType<typeof certificateRequestDALFactory>["saveExternalCaResumeState"]>[1],
    "metadataPatch"
  >,
  updatedRows: object[] = []
) => {
  const db = knex({ client: "pg" });
  // knex types `client` as any, which vitest 5 spies as returning void, so give the mocked methods their real shape.
  const client = db.client as {
    acquireConnection: () => Promise<unknown>;
    releaseConnection: (connection: unknown) => Promise<unknown>;
    query: (connection: unknown, statement: unknown) => Promise<unknown>;
  };
  vi.spyOn(client, "acquireConnection").mockResolvedValue({});
  vi.spyOn(client, "releaseConnection").mockResolvedValue(undefined);
  const query = vi.spyOn(client, "query").mockImplementation(async (_connection, statement) => ({
    ...(statement as object),
    response: { rows: updatedRows, rowCount: updatedRows.length, command: "UPDATE" }
  }));
  const saved = await certificateRequestDALFactory(db as TDbClient).saveExternalCaResumeState(REQUEST_ID, {
    metadataPatch: { gcpCas: { sentToPool: "projects/p/locations/l/caPools/pool" } },
    ...options
  });
  await db.destroy();
  return { saved, statement: query.mock.calls[0][1] as { sql: string; bindings: unknown[] } };
};

describe("certificateRequestDAL.saveExternalCaResumeState", () => {
  test("updates only a pending request, and adds no metadata condition when none is asked for", async () => {
    const { statement } = await captureSave({});

    expect(statement.sql).toBe(
      `update "certificate_requests" set "metadata" = (${STORED_METADATA} || ?::jsonb)::text where "certificate_requests"."id" = ? and "status" = ? returning *`
    );
    expect(statement.bindings).toEqual([
      JSON.stringify({ gcpCas: { sentToPool: "projects/p/locations/l/caPools/pool" } }),
      REQUEST_ID,
      "pending"
    ]);
  });

  test("saves only while the guarded metadata path is unset, read from the same stored metadata the update merges into", async () => {
    const { statement } = await captureSave({ onlyIfMetadataPath: { path: "gcpCas.claimedBy", is: null } });

    expect(statement.sql).toBe(
      `update "certificate_requests" set "metadata" = (${STORED_METADATA} || ?::jsonb)::text where "certificate_requests"."id" = ? and "status" = ? and (${STORED_METADATA} #>> string_to_array(?, '.')) IS NULL returning *`
    );
    expect(statement.bindings).toEqual([
      JSON.stringify({ gcpCas: { sentToPool: "projects/p/locations/l/caPools/pool" } }),
      REQUEST_ID,
      "pending",
      "gcpCas.claimedBy"
    ]);
  });

  test("saves only while the guarded metadata path holds the given value", async () => {
    const { statement } = await captureSave({ onlyIfMetadataPath: { path: "gcpCas.claimedBy", is: RUN_ID } });

    expect(statement.sql).toBe(
      `update "certificate_requests" set "metadata" = (${STORED_METADATA} || ?::jsonb)::text where "certificate_requests"."id" = ? and "status" = ? and (${STORED_METADATA} #>> string_to_array(?, '.')) = ? returning *`
    );
    expect(statement.bindings).toEqual([
      JSON.stringify({ gcpCas: { sentToPool: "projects/p/locations/l/caPools/pool" } }),
      REQUEST_ID,
      "pending",
      "gcpCas.claimedBy",
      RUN_ID
    ]);
  });

  test("returns null when no row matched, so the caller can tell the save didn't happen", async () => {
    await expect(captureSave({ onlyIfMetadataPath: { path: "gcpCas.claimedBy", is: null } })).resolves.toMatchObject({
      saved: null
    });
    await expect(captureSave({}, [{ id: REQUEST_ID }])).resolves.toMatchObject({ saved: { id: REQUEST_ID } });
  });
});
