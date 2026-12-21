import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { PgSqlLock } from "@app/keystore/keystore";

import { pkiDiscoveryConfigDALFactory } from "./pki-discovery-config-dal";
import { failScanRun, finishScanRun, startScanRun } from "./pki-discovery-scan-run-fns";
import { PkiDiscoveryScanStatus } from "./pki-discovery-types";

type TCall = { handle: string; op: string; args: unknown[] };

// A knex stand-in that records which handle (the pool or a transaction) ran each statement, in order.
const fakeKnex = (handle: string, calls: TCall[], claimedRow: unknown) => {
  const builder = (): unknown =>
    new Proxy(
      {},
      {
        get: (_target, op: string) => {
          if (op === "then") return undefined;
          return (...args: unknown[]) => {
            calls.push({ handle, op, args });
            return op === "returning" ? Promise.resolve(claimedRow ? [claimedRow] : []) : builder();
          };
        }
      }
    );
  const knex = Object.assign(() => builder(), {
    raw: (...args: unknown[]) => {
      calls.push({ handle, op: "raw", args });
      return Promise.resolve();
    }
  });
  return knex as unknown as Knex;
};

const setup = (claimedRow: unknown = { id: "job-1" }) => {
  const calls: TCall[] = [];
  const db = Object.assign(fakeKnex("pool", calls, claimedRow), {
    transaction: async <T>(cb: (trx: Knex) => Promise<T>) => cb(fakeKnex("trx", calls, claimedRow)),
    replicaNode: () => fakeKnex("replica", calls, claimedRow),
    primaryNode: () => fakeKnex("pool", calls, claimedRow)
  });
  return { calls, dal: pkiDiscoveryConfigDALFactory(db as unknown as TDbClient) };
};

const lockOf = (calls: TCall[]) =>
  calls.findIndex(
    ({ op, args }) =>
      op === "raw" &&
      String(args[0]).includes("pg_advisory_xact_lock") &&
      (args[1] as unknown[])[0] === PgSqlLock.PkiDiscoveryScanClaim("project-1")
  );

describe("claimScanSlot", () => {
  test("claims inside one transaction that holds the project's claim lock before the update", async () => {
    const { calls, dal } = setup();

    await expect(dal.claimScanSlot("job-1", "project-1")).resolves.toEqual({ id: "job-1" });

    const lock = lockOf(calls);
    const update = calls.findIndex(({ op }) => op === "update");
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(update);
    expect(calls.every(({ handle }) => handle === "trx")).toBe(true);
  });

  test("takes the lock in the caller's transaction when one is passed", async () => {
    const { calls, dal } = setup();
    const callerTx = fakeKnex("caller", calls, { id: "job-1" });

    await dal.claimScanSlot("job-1", "project-1", callerTx);

    expect(lockOf(calls)).toBeGreaterThanOrEqual(0);
    expect(calls.every(({ handle }) => handle === "caller")).toBe(true);
  });

  test("returns null when the update claims no row", async () => {
    const { dal } = setup(null);

    await expect(dal.claimScanSlot("job-1", "project-1")).resolves.toBeNull();
  });
});

describe("findScanStates", () => {
  test("reads back every column a scan writes to its job", async () => {
    const { calls, dal } = setup();
    const deps = {
      pkiDiscoveryConfigDAL: dal,
      pkiDiscoveryScanHistoryDAL: { create: async () => ({ id: "scan-1" }), updateById: async () => ({}) }
    } as unknown as Parameters<typeof startScanRun>[2];
    await dal.claimScanSlot("job-1", "project-1");
    await dal.releaseScanClaim("job-1", null);
    await startScanRun("job-1", new Date(), deps);
    await finishScanRun(
      {
        discoveryId: "job-1",
        scanHistoryId: "scan-1",
        status: PkiDiscoveryScanStatus.Completed,
        completedAt: new Date(),
        targetsScannedCount: 1,
        certificatesFoundCount: 1,
        installationsFoundCount: 1,
        errorMessage: null
      },
      deps
    );
    await failScanRun("job-1", "scan-1", new Error("failed"), deps);
    const written = new Set(
      calls.filter(({ op }) => op === "update").flatMap(({ args }) => Object.keys(args[0] as object))
    );
    calls.length = 0;

    await dal.findScanStates("project-1", ["job-1"], fakeKnex("primary", calls, null));

    const selected = calls.filter(({ op }) => op === "select").flatMap(({ args }) => args as string[]);
    expect(written.size).toBeGreaterThan(0);
    expect(selected.filter((column) => column !== "id").sort()).toEqual([...written].sort());
    expect(calls.every(({ handle }) => handle === "primary")).toBe(true);
  });
});
