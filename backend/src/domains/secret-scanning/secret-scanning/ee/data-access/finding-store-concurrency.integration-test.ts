import { randomUUID } from "node:crypto";

import type { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";

import { TScanRecord } from "../models/scan";
import { SecretScanningFindingStatus } from "../models/secret-scanning-enums";
import {
  buildTransactionStores,
  postgresSecretScanningStoresFixture
} from "../testing/postgres-secret-scanning-stores-fixture";
import { buildFindingRecord, buildLocationRecord, buildLocationRow } from "../testing/row-fixtures";
import { buildScenario } from "../testing/secret-scanning-stores-fixture";
import { waitForBlockedBy } from "../testing/wait-for-blocked";

describe("FindingStore on Postgres", () => {
  const h = setupIntegration();

  const setupScenario = async () => {
    const fixture = await postgresSecretScanningStoresFixture(h);
    const given = buildScenario(fixture);
    const { id: dataSourceId, projectId } = await given.dataSource();
    const newScan = async () => given.scan({ resourceId: (await given.resource({ dataSourceId })).id });
    const inputOf = (scan: TScanRecord, rows = [buildLocationRow()]) => ({
      projectId,
      resourceId: scan.resourceId,
      scanId: scan.id,
      rows
    });
    return { ...fixture, given, dataSourceId, projectId, newScan, inputOf };
  };

  // Runs `first` in a transaction left open until `second` waits on it, then commits both.
  const overlap = async <T>(first: (trx: Knex) => Promise<unknown>, second: (trx: Knex) => Promise<T>): Promise<T> => {
    const holder = await h.db.transaction();
    const waiter = await h.db.transaction();
    try {
      await first(holder);
      const waiting = second(waiter);
      await waitForBlockedBy(h.db, holder);
      await holder.commit();
      const result = await waiting;
      await waiter.commit();
      return result;
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
      if (!waiter.isCompleted()) await waiter.rollback();
    }
  };

  const findingsInProject = (projectId: string) =>
    h
      .db(TableName.SecretScanningFinding)
      .join(
        TableName.SecretScanningResource,
        `${TableName.SecretScanningResource}.id`,
        `${TableName.SecretScanningFinding}.resourceId`
      )
      .join(
        TableName.SecretScanningDataSource,
        `${TableName.SecretScanningDataSource}.id`,
        `${TableName.SecretScanningResource}.dataSourceId`
      )
      .where(`${TableName.SecretScanningDataSource}.projectId`, projectId)
      .select<{ id: string; locationCount: number }[]>(
        `${TableName.SecretScanningFinding}.id`,
        h.db.raw(`(SELECT count(*)::int FROM ?? WHERE "findingId" = ??) AS "locationCount"`, [
          TableName.SecretScanningFindingLocation,
          `${TableName.SecretScanningFinding}.id`
        ])
      );

  describe("FindingStore.persistLocations", () => {
    test("should save one finding with two places when two resources' scans find a secret at once", async () => {
      // Setup
      const { projectId, newScan, inputOf } = await setupScenario();
      const row = buildLocationRow();
      const [first, second] = [await newScan(), await newScan()];

      // Action
      const { scannedLocations } = await overlap(
        (trx) => buildTransactionStores(trx).findingStore.persistLocations(inputOf(first, [row])),
        (trx) => buildTransactionStores(trx).findingStore.persistLocations(inputOf(second, [row]))
      );

      // Assert
      expect(await findingsInProject(projectId)).toEqual([{ id: scannedLocations[0].id, locationCount: 2 }]);
    });

    test("should save a place once when two scans of a resource find it at once", async () => {
      // Setup
      const { given, projectId, newScan, inputOf } = await setupScenario();
      const row = buildLocationRow({ secretFindingBlindIndex: null });
      const scan = await newScan();
      const overlapping = await given.scan({ resourceId: scan.resourceId });

      // Action
      const { scannedLocations } = await overlap(
        (trx) => buildTransactionStores(trx).findingStore.persistLocations(inputOf(scan, [row])),
        (trx) => buildTransactionStores(trx).findingStore.persistLocations(inputOf(overlapping, [row]))
      );

      // Assert
      expect(scannedLocations[0].isNew).toBe(false);
      expect(await findingsInProject(projectId)).toEqual([{ id: scannedLocations[0].id, locationCount: 1 }]);
    });

    test("should return the status a triage it waited for left", async () => {
      // Setup
      const { stores, newScan, inputOf } = await setupScenario();
      const row = buildLocationRow();
      const scan = await newScan();
      const [{ id }] = (
        await h.db.transaction((trx) => buildTransactionStores(trx).findingStore.persistLocations(inputOf(scan, [row])))
      ).scannedLocations;
      const nextScan = await newScan();

      // Action
      const { scannedLocations } = await overlap(
        (trx) =>
          buildTransactionStores(trx).findingStore.saveTriage([id], { status: SecretScanningFindingStatus.Ignore }),
        (trx) => buildTransactionStores(trx).findingStore.persistLocations(inputOf(nextScan, [row]))
      );

      // Assert
      expect(scannedLocations[0].status).toBe(SecretScanningFindingStatus.Ignore);
      expect((await stores.findingStore.findByIdWithDetails(id))?.locationCount).toBe(2);
    });

    test("should save more findings than one statement takes, a thousand at a time", async () => {
      // Setup
      const { stores, newScan, inputOf } = await setupScenario();
      const scan = await newScan();
      const rows = Array.from({ length: 5000 }, () => buildLocationRow());
      const inserts: string[] = [];

      // Action
      const { scannedLocations } = await h.db.transaction((trx) => {
        trx.on("query", ({ sql }: { sql: string }) => {
          const table = /^insert into "([a-z_]+)"/.exec(sql)?.[1];
          if (table) inserts.push(table);
        });
        return buildTransactionStores(trx).findingStore.persistLocations(inputOf(scan, rows));
      });

      // Assert
      expect(scannedLocations.map(({ fingerprint }) => fingerprint)).toEqual(
        rows.map(({ fingerprint }) => fingerprint)
      );
      expect(await stores.findingStore.countByScanId(scan.id)).toEqual({
        locations: 5000,
        findings: 5000,
        unresolvedFindings: 5000
      });
      expect(inserts).toEqual([
        ...Array.from({ length: 5 }, () => TableName.SecretScanningFinding),
        ...Array.from({ length: 5 }, () => TableName.SecretScanningFindingLocation)
      ]);
    });
  });

  describe("FindingStore.persistLocations merging findings with no blind index", () => {
    const timesOf = async (id: string) => {
      const { rows } = await h.db.raw<{ rows: Record<string, string | null>[] }>(
        `SELECT "createdAt"::text, "lastDetectedAt"::text, "triagedAt"::text, "resolvedAt"::text FROM ?? WHERE id = ?`,
        [TableName.SecretScanningFinding, id]
      );
      return rows[0];
    };

    const setTimes = (id: string, times: Record<string, string>) =>
      h.db(TableName.SecretScanningFinding).where({ id }).update(times);

    test("should keep the microseconds of the earliest created, latest detected and verdict's times", async () => {
      // Setup
      const { inTransaction, given, newScan, inputOf } = await setupScenario();
      const scan = await newScan();
      const status = SecretScanningFindingStatus.Resolved;
      const oldest = await given.locatedFinding(scan, { status });
      const latest = await given.locatedFinding(scan, { status });
      await setTimes(oldest.id, {
        createdAt: "2026-01-01 00:00:00.123456+00",
        lastDetectedAt: "2026-01-01 00:00:00.123456+00",
        triagedAt: "2026-01-03 00:00:00.111111+00"
      });
      await setTimes(latest.id, {
        createdAt: "2026-01-02 00:00:00.222222+00",
        lastDetectedAt: "2026-01-05 00:00:00.654321+00",
        triagedAt: "2026-01-04 00:00:00.333333+00",
        resolvedAt: "2026-01-04 00:00:00.444444+00"
      });
      const rows = [oldest, latest].map(({ fingerprint }) =>
        buildLocationRow({ fingerprint, secretFindingBlindIndex: "merged-value" })
      );

      // Action
      await inTransaction(({ findingStore }) => findingStore.persistLocations(inputOf(scan, rows)));

      // Assert
      expect(await timesOf(latest.id)).toBeUndefined();
      expect(await timesOf(oldest.id)).toEqual({
        createdAt: "2026-01-01 00:00:00.123456+00",
        lastDetectedAt: "2026-01-05 00:00:00.654321+00",
        triagedAt: "2026-01-04 00:00:00.333333+00",
        resolvedAt: "2026-01-04 00:00:00.444444+00"
      });
    });

    test("should give only the oldest place the merged-away finding's ID and move every place", async () => {
      // Setup
      const { inTransaction, given, newScan, inputOf } = await setupScenario();
      const scan = await newScan();
      const kept = await given.locatedFinding(scan, { createdAt: new Date("2026-01-01") });
      const merged = await given.finding(scan, { createdAt: new Date("2026-01-02") });
      const newer = await given.location(scan, merged.id, { createdAt: new Date("2026-01-04") });
      const older = await given.location(scan, merged.id, { createdAt: new Date("2026-01-03") });
      const rows = [kept, older].map(({ fingerprint }) =>
        buildLocationRow({ fingerprint, secretFindingBlindIndex: "merged-value" })
      );

      // Action
      await inTransaction(({ findingStore }) => findingStore.persistLocations(inputOf(scan, rows)));

      // Assert
      const places = await h.db(TableName.SecretScanningFindingLocation).where({ findingId: kept.id });
      const idByFingerprint = new Map(places.map(({ id, fingerprint }) => [fingerprint, id]));
      expect(places).toHaveLength(3);
      expect(idByFingerprint.get(older.fingerprint)).toBe(merged.id);
      expect(idByFingerprint.get(newer.fingerprint)).toBe(newer.id);
    });
  });

  describe("FindingStore.detachResources", () => {
    test("should wait for scans that are saving, and keep the finding they also found elsewhere", async () => {
      // Setup
      const { stores, projectId, newScan, inputOf } = await setupScenario();
      const row = buildLocationRow();
      const [scan, elsewhere] = [await newScan(), await newScan()];

      // Action
      await overlap(
        async (trx) => {
          const { findingStore } = buildTransactionStores(trx);
          await findingStore.persistLocations(inputOf(scan, [row]));
          await findingStore.persistLocations(inputOf(elsewhere, [row]));
        },
        async (trx) => {
          const { findingStore, resourceStore } = buildTransactionStores(trx);
          await findingStore.detachResources({ projectId, resourceIds: [scan.resourceId] });
          await resourceStore.deleteById(scan.resourceId);
        }
      );

      // Assert
      const [finding, ...others] = await findingsInProject(projectId);
      expect(others).toEqual([]);
      expect(await stores.findingStore.findByIdWithDetails(finding.id)).toMatchObject({
        resourceId: elsewhere.resourceId,
        scanId: elsewhere.id,
        locationCount: 1
      });
    });

    test("should leave no deadlock and no finding without a place when scans, triage and deletes overlap", async () => {
      // Setup
      const { stores, inTransaction, given, projectId, newScan, inputOf } = await setupScenario();
      const rowsOfEveryScan = Array.from({ length: 20 }, () => buildLocationRow());
      const scans = [await newScan(), await newScan(), await newScan(), await newScan()];
      const deletedResourceIds = scans.slice(2).map(({ resourceId }) => resourceId);
      const seeded = await inTransaction(({ findingStore }) =>
        findingStore.persistLocations(inputOf(scans[2], rowsOfEveryScan))
      );
      const findingIds = [...new Set(seeded.scannedLocations.map(({ id }) => id))].sort();
      const rescans = await Promise.all(scans.map(({ resourceId }) => given.scan({ resourceId })));

      const persist = (scan: TScanRecord) => {
        // Each scan reports the shared secrets in another order, so only the store's own order can prevent a deadlock.
        const rows = rowsOfEveryScan
          .map((row) => ({ ...row, fingerprint: randomUUID() }))
          .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
        return inTransaction(({ findingStore }) => findingStore.persistLocations(inputOf(scan, rows)));
      };
      const triage = (id: string) =>
        inTransaction(async ({ findingStore }) => {
          const finding = await findingStore.findByIdOrLocationIdForUpdate(id);
          if (finding) await findingStore.saveTriage([id], { status: SecretScanningFindingStatus.Resolved });
        });
      const deleteResource = async (resourceId: string) => {
        const scope = { projectId, resourceIds: [resourceId] };
        await inTransaction(({ findingStore }) => findingStore.detachResourcesBatch(scope, 1000));
        await inTransaction(async ({ findingStore, resourceStore }) => {
          await findingStore.detachResources(scope);
          await resourceStore.deleteById(resourceId);
        });
      };

      // Action
      const results = await Promise.allSettled([
        ...rescans.map(persist),
        ...findingIds.map(triage),
        ...deletedResourceIds.map(deleteResource),
        ...rescans.map(persist)
      ]);

      // Assert
      // A scan whose resource was deleted under it can't save its places.
      const unexpected = results.filter(
        (result) =>
          result.status === "rejected" &&
          ((result.reason as DatabaseError).error as { code?: string })?.code !== DatabaseErrorCode.ForeignKeyViolation
      );
      const findings = await findingsInProject(projectId);
      expect(unexpected).toEqual([]);
      expect(findings).toHaveLength(rowsOfEveryScan.length);
      expect(findings.filter(({ locationCount }) => !locationCount)).toEqual([]);
      expect(await stores.resourceStore.findById(deletedResourceIds[0])).toBeNull();
    });
  });

  describe("FindingStore.detachResourcesBatch", () => {
    const seedLocatedFindings = async (scan: TScanRecord, count: number) => {
      const findings = Array.from({ length: count }, () =>
        buildFindingRecord({ resourceId: scan.resourceId, scanId: scan.id })
      );
      await h.db.batchInsert(TableName.SecretScanningFinding, findings, 500);
      await h.db.batchInsert(
        TableName.SecretScanningFindingLocation,
        findings.map(({ id: findingId, fingerprint }) =>
          buildLocationRecord({ findingId, fingerprint, resourceId: scan.resourceId, scanId: scan.id })
        ),
        500
      );
    };

    const showStatementTimeout = async (trx: Knex) => {
      const { rows } = await trx.raw<{ rows: { statement_timeout: string }[] }>("SHOW statement_timeout");
      return rows[0].statement_timeout;
    };

    test("should detach a large data source in batches, each committed by itself", async () => {
      // Setup
      const { stores, inTransaction, projectId, dataSourceId, newScan } = await setupScenario();
      await seedLocatedFindings(await newScan(), 2300);
      const left: number[] = [];

      // Action
      let detached: number;
      do {
        // eslint-disable-next-line no-await-in-loop
        detached = await inTransaction(({ findingStore }) =>
          findingStore.detachResourcesBatch({ projectId, dataSourceId }, 1000)
        );
        // eslint-disable-next-line no-await-in-loop
        left.push(await stores.findingStore.countByProjectId({ projectId }));
      } while (detached === 1000);

      // Assert
      expect(left).toEqual([1300, 300, 0]);
    });

    test("should limit how long its own statements run, and not the delete's", async () => {
      // Setup
      const { projectId, dataSourceId } = await setupScenario();
      const scope = { projectId, dataSourceId };

      // Action
      const inBatch = await h.db.transaction(async (trx) => {
        await buildTransactionStores(trx).findingStore.detachResourcesBatch(scope, 1000);
        return showStatementTimeout(trx);
      });
      const inDelete = await h.db.transaction(async (trx) => {
        await buildTransactionStores(trx).findingStore.detachResources(scope);
        return showStatementTimeout(trx);
      });

      // Assert
      expect([inBatch, inDelete]).toEqual(["1min", "0"]);
    });
  });
});
