// Temporary: runs the same scenarios through the legacy DAL and the stores and expects the same rows, results and
// statements. Delete this file together with the legacy DAL.
import { randomUUID } from "node:crypto";

import type { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { secretScanningAlertDALFactory } from "@app/ee/services/secret-scanning-v2/secret-scanning-alert-dal";
import { secretScanningV2DALFactory } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-dal";
import { PgSqlLock } from "@app/keystore/keystore";
import { OrderByDirection } from "@app/lib/types";

import { DataSource, TDataSourceRecord } from "../models/data-source";
import { TFindingRecord } from "../models/finding";
import { Resource, TResourceRecord } from "../models/resource";
import { Scan, TScanRecord } from "../models/scan";
import { ScanConfig } from "../models/scan-config";
import { TFindingLocationRow } from "../models/scan-match";
import {
  SecretScanningDataSource,
  SecretScanningFindingOrderBy,
  SecretScanningFindingSeverity,
  SecretScanningFindingStatus,
  SecretScanningResourceOrderBy,
  SecretScanningScanStatus,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../models/secret-scanning-enums";
import { TFindingFilter, TFindingLocation, TFindingScope } from "../services/dependencies";
import {
  buildTransactionStores,
  postgresSecretScanningStoresFixture
} from "../testing/postgres-secret-scanning-stores-fixture";
import {
  buildDataSourceRecord,
  buildFindingRecord,
  buildLocationRecord,
  buildResourceRecord,
  buildScanRecord
} from "../testing/row-fixtures";
import { ScanStore } from "./scan-store";
import { SECRET_SCANNING_LOCK_IDS } from "./secret-scanning-locks";

// Every seeded time is before it, and every time a scenario writes is after.
const SEEDED_BEFORE = "2026-07-01";
const DAY_MS = 24 * 60 * 60 * 1000;

const newRandom = (seed: number) => {
  let state = seed;
  const next = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  return {
    chance: (probability: number) => next() < probability,
    int: (below: number) => Math.floor(next() * below),
    pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)],
    date: () => new Date(Date.UTC(2026, 0, 1) + Math.floor(next() * 170 * DAY_MS))
  };
};

type TWorld = {
  projectId: string;
  orgId: string;
  dataSources: TDataSourceRecord[];
  resources: TResourceRecord[];
  scans: TScanRecord[];
  findings: TFindingRecord[];
  locations: TFindingLocation[];
};

const VALUES = ["value-a", "value-b", "value-c", "value-d", "value-e"];

describe("legacy DAL and stores", () => {
  const h = setupIntegration();

  const legacyDAL = () => secretScanningV2DALFactory(h.db);

  const seedWorld = async (seed: number): Promise<TWorld> => {
    const random = newRandom(seed);
    const fixture = await postgresSecretScanningStoresFixture(h);
    const { projectId, orgId } = await fixture.newProject();
    const userId = await fixture.newUserId();

    const dataSources = [
      buildDataSourceRecord({ projectId, connectionId: await fixture.newConnectionId(orgId) }),
      buildDataSourceRecord({
        projectId,
        connectionId: await fixture.newConnectionId(orgId),
        type: SecretScanningDataSource.GitLab
      }),
      buildDataSourceRecord({ projectId, connectionId: null })
    ].map((dataSource) => ({ ...dataSource, createdAt: random.date(), updatedAt: random.date() }));

    const resources = Array.from({ length: 6 }, (_, index) =>
      buildResourceRecord({
        dataSourceId: dataSources[index % 2].id,
        name: `${random.pick(["Acme", "acme"])}/repo_${index}`,
        createdAt: random.date(),
        updatedAt: random.date()
      })
    );

    const scans = Array.from({ length: 14 }, (_, index) => {
      const status = random.pick(Object.values(SecretScanningScanStatus));
      return buildScanRecord({
        resourceId: resources[index % 5].id,
        status,
        statusMessage: status === SecretScanningScanStatus.Failed ? "failed" : null,
        type: random.pick(Object.values(SecretScanningScanType)),
        trigger: random.pick([null, ...Object.values(SecretScanningScanTrigger)]),
        createdAt: random.date(),
        startedAt: random.chance(0.6) ? random.date() : null,
        progressUpdatedAt: random.chance(0.4) ? random.date() : null,
        metadata: random.chance(0.3) ? { pullRequest: index } : null
      });
    });

    const findings: TFindingRecord[] = [];
    const locations: TFindingLocation[] = [];
    for (let index = 0; index < 30; index += 1) {
      const scan = random.pick(scans);
      const isTriaged = random.chance(0.5);
      const status = random.pick(Object.values(SecretScanningFindingStatus));
      const finding = buildFindingRecord({
        resourceId: scan.resourceId,
        scanId: scan.id,
        fingerprint: `commit-${index}:file:rule:1:1`,
        details: { author: `author-${random.int(5)}`, index },
        rule: `rule-${random.int(4)}`,
        secretFindingBlindIndex: random.chance(0.4) ? random.pick(VALUES) : null,
        status,
        triageComment: random.chance(0.4) ? `comment-${index}` : null,
        triagedAt: isTriaged ? random.date() : null,
        triagedByUserId: isTriaged && random.chance(0.5) ? userId : null,
        resolvedAt: status === SecretScanningFindingStatus.Resolved ? random.date() : null,
        createdByScanId: random.chance(0.8) ? scan.id : null,
        lastDetectedAt: random.date(),
        createdAt: random.date(),
        updatedAt: random.date()
      });
      findings.push(finding);
      for (let place = 0; place < random.int(4); place += 1) {
        const locationScan = place === 0 ? scan : random.pick(scans);
        locations.push(
          buildLocationRecord({
            findingId: finding.id,
            resourceId: locationScan.resourceId,
            scanId: locationScan.id,
            fingerprint: place === 0 ? finding.fingerprint : `commit-${index}-${place}:file:rule:1:1`,
            rule: finding.rule,
            details: { author: `author-${random.int(5)}`, index, place },
            createdAt: random.date()
          })
        );
      }
    }

    await h.db(TableName.SecretScanningDataSource).insert(dataSources);
    await h.db(TableName.SecretScanningResource).insert(resources);
    await h.db(TableName.SecretScanningScan).insert(scans);
    await h.db(TableName.SecretScanningFinding).insert(findings);
    await h.db(TableName.SecretScanningFindingLocation).insert(locations);
    // Microseconds a JS Date can't hold, so a copy that goes through one is caught.
    await h.db.raw(`UPDATE ?? SET "createdAt" = "createdAt" + interval '7 microseconds', "updatedAt" = "updatedAt"`, [
      TableName.SecretScanningFinding
    ]);

    return { projectId, orgId, dataSources, resources, scans, findings, locations };
  };

  // Rows by ID, with timestamps as text to keep their microseconds.
  const dumpProject = async (trx: Knex, projectId: string) => {
    const inProject = `"dataSourceId" IN (SELECT id FROM ${TableName.SecretScanningDataSource} WHERE "projectId" = :projectId)`;
    const ofResources = `"resourceId" IN (SELECT id FROM ${TableName.SecretScanningResource} WHERE ${inProject})`;
    const tables = [
      [TableName.SecretScanningDataSource, `"projectId" = :projectId`],
      [TableName.SecretScanningResource, inProject],
      [TableName.SecretScanningScan, ofResources],
      [TableName.SecretScanningFinding, ofResources],
      [TableName.SecretScanningFindingLocation, ofResources],
      [TableName.SecretScanningConfig, `"projectId" = :projectId`]
    ];
    const dump: Record<string, Record<string, unknown>[]> = {};
    for (const [table, condition] of tables) {
      // eslint-disable-next-line no-await-in-loop
      const { rows } = await trx.raw<{ rows: { row: Record<string, unknown> }[] }>(
        `SELECT to_jsonb(t) AS row FROM ${table} AS t WHERE ${condition}`,
        { projectId }
      );
      dump[table] = rows.map(({ row }) => row);
    }
    return dump;
  };

  type TDump = Awaited<ReturnType<typeof dumpProject>>;

  // Names the IDs a run generated after what they identify, and drops the exact times it wrote.
  const normalize = (dump: TDump, results: unknown, seededIds: Set<string>) => {
    const labelById = new Map<string, string>();
    const label = (table: TableName, nameOf: (row: Record<string, unknown>) => string) =>
      dump[table].forEach((row) => {
        if (!seededIds.has(row.id as string)) labelById.set(row.id as string, `${table}:${nameOf(row)}`);
      });
    label(TableName.SecretScanningDataSource, (row) => row.name as string);
    label(TableName.SecretScanningResource, (row) => row.externalId as string);
    label(TableName.SecretScanningScan, (row) => `${row.resourceId as string}:${row.trigger as string}`);
    label(TableName.SecretScanningFinding, (row) => `${row.resourceId as string}:${row.fingerprint as string}`);
    label(TableName.SecretScanningFindingLocation, (row) => `${row.resourceId as string}:${row.fingerprint as string}`);
    label(TableName.SecretScanningConfig, () => "config");

    const clean = (value: unknown): unknown =>
      JSON.parse(JSON.stringify(value ?? null), (_key, item: unknown) => {
        if (typeof item !== "string") return item;
        if (/^\d{4}-\d\d-\d\dT\d\d:/.test(item) && item > SEEDED_BEFORE) return "written now";
        return labelById.get(item) ?? item;
      });
    const sorted = Object.fromEntries(
      Object.entries(dump).map(([table, rows]) => [
        table,
        (clean(rows) as { id: string }[]).sort((a, b) => a.id.localeCompare(b.id))
      ])
    );
    return { rows: sorted, results: clean(results) };
  };

  // What a statement does and to which table. Lock statements keep their arguments, so both the locks and their order
  // are compared.
  const shapeOf = ({ sql, bindings }: { sql: string; bindings?: unknown[] }) => {
    if (sql.includes("pg_advisory_xact_lock")) return `advisory lock ${String(bindings?.[0])}`;
    if (/^SET LOCAL/i.test(sql)) return sql;
    const verb = sql.trim().split(/\s/)[0].toLowerCase();
    const table = /(?:from|into|update)\s+"?([a-z_]+)"?/i.exec(sql)?.[1];
    return `${verb} ${table}${/for update/i.test(sql) ? " for update" : ""}`;
  };

  const runRolledBack = async (world: TWorld, work: (trx: Knex.Transaction) => Promise<unknown>) => {
    const trx = await h.db.transaction();
    const statements: string[] = [];
    try {
      trx.on("query", (query: { sql: string; bindings?: unknown[] }) => statements.push(shapeOf(query)));
      const results = await work(trx);
      const ownStatements = [...statements];
      const seededIds = new Set(
        [world.dataSources, world.resources, world.scans, world.findings, world.locations].flatMap((records) =>
          records.map(({ id }) => id)
        )
      );
      return {
        ...normalize(await dumpProject(trx, world.projectId), results, seededIds),
        statements: ownStatements
      };
    } finally {
      await trx.rollback();
    }
  };

  const sortById = <T extends { id: string }>(records: T[]) => [...records].sort((a, b) => a.id.localeCompare(b.id));

  describe("saving findings", () => {
    const buildRows = (
      world: TWorld,
      scan: TScanRecord,
      seed: number,
      { withoutValues }: { withoutValues: boolean }
    ): TFindingLocationRow[] => {
      const random = newRandom(seed);
      const known = world.locations.filter(({ resourceId }) => resourceId === scan.resourceId);
      const pickValue = (index: number) =>
        withoutValues && random.chance(0.2) ? null : random.pick([...VALUES, `value-${index}`]);
      // A new place holds one value, since its fingerprint has the line and column of the match.
      const newPlaces = Array.from({ length: 12 }, (_, index) => ({
        fingerprint: `new-${seed}-${index}:file:rule:1:1`,
        secretFindingBlindIndex: pickValue(index)
      }));
      return Array.from({ length: 18 }, (_, index) => ({
        rule: `rule-${random.int(4)}`,
        details: { author: `author-${index}` },
        severity: SecretScanningFindingSeverity.High,
        ...(known.length && random.chance(0.6)
          ? { fingerprint: random.pick(known).fingerprint, secretFindingBlindIndex: pickValue(index) }
          : random.pick(newPlaces))
      }));
    };

    test.each(Array.from({ length: 25 }, (_, index) => index + 1))(
      "should save, merge, reopen and detach the same rows in world %i",
      async (seed) => {
        // Setup
        const world = await seedWorld(seed);
        const { projectId } = world;
        const random = newRandom(seed * 31);
        const scans = [random.pick(world.scans), random.pick(world.scans), random.pick(world.scans)];
        const scope: TFindingScope = {
          projectId,
          resourceIds: [world.resources.find(({ id }) => scans.every(({ resourceId }) => resourceId !== id))!.id]
        };
        // Findings created without a value share their created time, so only the last scan may bring them.
        const inputs = scans.map((scan, index) => ({
          projectId,
          resourceId: scan.resourceId,
          scanId: scan.id,
          rows: buildRows(world, scan, seed * 100 + index, { withoutValues: index === scans.length - 1 })
        }));

        // Action
        const legacy = await runRolledBack(world, async (trx) => {
          const results: unknown[] = [];
          await legacyDAL().findings.detachResources(scope, trx);
          for (const input of inputs) {
            // eslint-disable-next-line no-await-in-loop
            const saved = await legacyDAL().findings.persistLocations(input as never, trx);
            results.push(saved.scannedLocations, sortById(saved.reopenedFindings));
          }
          return results;
        });
        const current = await runRolledBack(world, async (trx) => {
          const { findingStore } = buildTransactionStores(trx);
          const results: unknown[] = [];
          await findingStore.detachResources(scope);
          for (const input of inputs) {
            // eslint-disable-next-line no-await-in-loop
            const saved = await findingStore.persistLocations(input);
            results.push(saved.scannedLocations, sortById(saved.reopenedFindings));
          }
          return results;
        });

        // Assert
        expect(current).toEqual(legacy);
      }
    );

    test("should cover merged, reopened, new and repeated findings", async () => {
      // Setup
      const covered = { merged: 0, reopened: 0, isNew: 0, repeated: 0 };

      // Action
      for (let seed = 1; seed <= 5; seed += 1) {
        // eslint-disable-next-line no-await-in-loop
        const world = await seedWorld(seed);
        const scan = world.scans[seed];
        const rows = buildRows(world, scan, seed, { withoutValues: true });
        // eslint-disable-next-line no-await-in-loop
        const { rows: saved, results } = await runRolledBack(world, (trx) =>
          buildTransactionStores(trx).findingStore.persistLocations({
            projectId: world.projectId,
            resourceId: scan.resourceId,
            scanId: scan.id,
            rows
          })
        );
        const { scannedLocations, reopenedFindings } = results as {
          scannedLocations: { isNew: boolean }[];
          reopenedFindings: unknown[];
        };
        const savedIds = new Set(saved[TableName.SecretScanningFinding].map(({ id }) => id));
        covered.merged += world.findings.filter(({ id }) => !savedIds.has(id)).length;
        covered.reopened += reopenedFindings.length;
        covered.isNew += scannedLocations.filter(({ isNew }) => isNew).length;
        covered.repeated += scannedLocations.filter(({ isNew }) => !isNew).length;
      }

      // Assert
      expect(Object.values(covered).every((count) => count > 0)).toBe(true);
    });
  });

  describe("deletes", () => {
    test.each([1, 2, 3, 4, 5, 6])("should leave the same rows in world %i", async (seed) => {
      // Setup
      const world = await seedWorld(seed);
      const { projectId } = world;
      const dataSourceId = world.dataSources[0].id;
      const { id: resourceId } = world.resources[1];

      // Action
      const legacy = await runRolledBack(world, async (trx) => {
        await legacyDAL().findings.detachResources({ projectId, resourceIds: [resourceId] }, trx);
        await legacyDAL().resources.deleteById(resourceId, trx);
        await legacyDAL().findings.detachResources({ projectId, dataSourceId }, trx);
        await trx(TableName.SecretScanningDataSource).where({ id: dataSourceId }).delete();
      });
      const current = await runRolledBack(world, async (trx) => {
        const { findingStore, resourceStore, dataSourceStore } = buildTransactionStores(trx);
        await findingStore.detachResources({ projectId, resourceIds: [resourceId] });
        await resourceStore.deleteById(resourceId);
        await findingStore.detachResources({ projectId, dataSourceId });
        await dataSourceStore.deleteById(dataSourceId);
      });

      // Assert
      expect(current).toEqual(legacy);
    });

    test("should detach in batches down to the same rows", async () => {
      // Setup
      const [legacyWorld, world] = [await seedWorld(7), await seedWorld(7)];
      const remaining = async ({ projectId, dataSources, resources, findings }: TWorld) => {
        const dump = await dumpProject(h.db, projectId);
        const indexOf = (records: { id: string }[], id: unknown) => records.findIndex((record) => record.id === id);
        return dump[TableName.SecretScanningFinding]
          .map(({ id, resourceId, fingerprint, details }) => ({
            finding: indexOf(findings, id),
            resource: indexOf(resources, resourceId),
            fingerprint,
            details
          }))
          .sort((a, b) => a.finding - b.finding)
          .concat({ finding: -1, resource: dataSources.length, fingerprint: "end", details: null });
      };

      // Action
      await legacyDAL().findings.detachResourcesInBatches({
        projectId: legacyWorld.projectId,
        dataSourceId: legacyWorld.dataSources[0].id
      });
      const scope = { projectId: world.projectId, dataSourceId: world.dataSources[0].id };
      let detached: number;
      do {
        // eslint-disable-next-line no-await-in-loop
        detached = await h.db.transaction((trx) =>
          buildTransactionStores(trx).findingStore.detachResourcesBatch(scope, 4)
        );
      } while (detached === 4);

      // Assert
      expect(await remaining(world)).toEqual(await remaining(legacyWorld));
    });
  });

  describe("finding reads", () => {
    test("should search with the same filters, orders and pages", async () => {
      // Setup
      const world = await seedWorld(11);
      const { projectId } = world;
      const { stores } = await postgresSecretScanningStoresFixture(h);
      const filters: Partial<TFindingFilter>[] = [
        {},
        ...Object.values(SecretScanningFindingStatus).map((status) => ({ status })),
        ...world.resources.map(({ id }) => ({ resourceId: id })),
        ...world.dataSources.map(({ id }) => ({ dataSourceId: id })),
        ...world.scans.map(({ id }) => ({ scanId: id })),
        { offset: 3, limit: 4 },
        { status: SecretScanningFindingStatus.Unresolved, dataSourceId: world.dataSources[0].id }
      ];
      const searches = filters.flatMap((filter) =>
        Object.values(SecretScanningFindingOrderBy).flatMap((orderBy) =>
          Object.values(OrderByDirection).map((orderDirection) => ({
            orderBy,
            orderDirection,
            offset: 0,
            limit: 50,
            ...filter
          }))
        )
      );

      // Action
      const compared = [];
      for (const filter of searches) {
        // eslint-disable-next-line no-await-in-loop
        const [legacy, current] = await Promise.all([
          legacyDAL().findings.findByProjectId(projectId, filter as never),
          stores.findingStore.searchByProjectId({ projectId, filter })
        ]);
        compared.push({ legacy, current });
      }

      // Assert
      expect(compared.map(({ current }) => current)).toEqual(compared.map(({ legacy }) => legacy));
      expect(compared[0].current.totalCount).toBe(world.findings.length);
    });

    test("should count, look up and list places the same", async () => {
      // Setup
      const world = await seedWorld(12);
      const { projectId, findings, scans, resources, locations } = world;
      const { stores } = await postgresSecretScanningStoresFixture(h);
      const dal = legacyDAL();
      const findingIds = findings.map(({ id }) => id);
      const fingerprints = locations.map(({ fingerprint }) => fingerprint);
      const status = SecretScanningFindingStatus.Ignore as never;
      const byKey = (rows: object[]) => rows.map((row) => JSON.stringify(row, Object.keys(row).sort())).sort();

      // Action
      const legacy = [
        await dal.findings.countByProjectId(projectId),
        await dal.findings.countByProjectId(projectId, { status }),
        await Promise.all(scans.map(({ id }) => dal.findings.countByScanId(id))),
        await Promise.all(scans.map(({ id }) => dal.findings.countNewUnresolvedByScanId(id))),
        await Promise.all(findingIds.map((id) => dal.findings.findByIdWithDetails(id))),
        await Promise.all(findingIds.map((id) => dal.locations.findByFindingId(id, { offset: 0, limit: 2 }))),
        await Promise.all(
          resources.map(async ({ id: resourceId }) =>
            byKey(await dal.locations.findScannedByFingerprints({ resourceId, fingerprints }))
          )
        ),
        byKey(await dal.locations.findResourcesByFindingIds(findingIds))
      ];
      const { findingStore } = stores;
      const current = [
        await findingStore.countByProjectId({ projectId }),
        await findingStore.countByProjectId({ projectId, status }),
        await Promise.all(scans.map(({ id }) => findingStore.countByScanId(id))),
        await Promise.all(scans.map(({ id }) => findingStore.countNewUnresolvedByScanId(id))),
        await Promise.all(findingIds.map((id) => findingStore.findByIdWithDetails(id))),
        await Promise.all(
          findingIds.map((findingId) => findingStore.listLocations({ findingId, offset: 0, limit: 2 }))
        ),
        await Promise.all(
          resources.map(async ({ id: resourceId }) =>
            byKey(await findingStore.listScannedLocations({ resourceId, fingerprints }))
          )
        ),
        byKey(await findingStore.listResourcesOfFindings(findingIds))
      ];

      // Assert
      expect(current).toEqual(legacy);
    });

    test("should lock and triage the same findings", async () => {
      // Setup
      const world = await seedWorld(13);
      const ids = [...world.findings.map(({ id }) => id), ...world.locations.map(({ id }) => id)];
      const { id: resourceId } = world.resources[0];
      const changes = {
        status: SecretScanningFindingStatus.Resolved,
        triageComment: undefined,
        resolvedAt: new Date()
      };

      // Action
      const legacy = await runRolledBack(world, async (trx) => {
        const dal = legacyDAL().findings;
        const listed = await dal.findByIdsOrLocationIdsForUpdate(resourceId, ids, trx);
        const found = await dal.findByIdOrLocationIdForUpdate(world.locations[0].id, trx);
        await dal.updateById(found!.id, changes, trx);
        return [listed, found];
      });
      const current = await runRolledBack(world, async (trx) => {
        const { findingStore } = buildTransactionStores(trx);
        const listed = await findingStore.listByIdsOrLocationIdsForUpdate({ resourceId, ids });
        const found = await findingStore.findByIdOrLocationIdForUpdate(world.locations[0].id);
        await findingStore.saveTriage([found!.id], changes);
        return [listed, found];
      });

      // Assert
      expect(current).toEqual(legacy);
    });
  });

  describe("scans", () => {
    test("should move a scan between statuses the same", async () => {
      // Setup
      const world = await seedWorld(21);
      const { Queued, Scanning } = SecretScanningScanStatus;
      const resumePoint = { lastScannedCommit: "commit", lastScannedCommitDigest: "digest" };

      // Action
      const legacy = await runRolledBack(world, async (trx) => {
        const dal = legacyDAL().scans;
        const applied: boolean[] = [];
        for (const { id } of world.scans) {
          const inFlight = { id, $in: { status: [Queued, Scanning] } } as never;
          const scanning = { id, status: Scanning } as never;
          const now = new Date();
          // eslint-disable-next-line no-await-in-loop
          const started = await dal.update(
            inFlight,
            { status: Scanning, startedAt: now, progressUpdatedAt: now } as never,
            trx
          );
          // eslint-disable-next-line no-await-in-loop
          const progressed = await dal.update(scanning, { ...resumePoint, progressUpdatedAt: now } as never, trx);
          applied.push(started.length > 0, progressed.length > 0);
        }
        applied.push(
          await dal.markCompleted({ scanId: world.scans[0].id, metadata: { done: true } }, trx),
          await dal.markCompleted({ scanId: world.scans[1].id }, trx),
          await dal.markFailed(
            { scanId: world.scans[2].id, statusMessage: "failed now", fromStatuses: [Queued, Scanning] as never },
            trx
          )
        );
        return applied;
      });
      const current = await runRolledBack(world, async (trx) => {
        const scanStore = new ScanStore(singleStoreConnection(trx));
        const applied: boolean[] = [];
        for (const { id } of world.scans) {
          // eslint-disable-next-line no-await-in-loop
          applied.push(await scanStore.transition(id, Scan.start({ trackProgress: true })));
          // eslint-disable-next-line no-await-in-loop
          applied.push(await scanStore.transition(id, Scan.recordProgress(resumePoint)));
        }
        applied.push(
          await scanStore.transition(world.scans[0].id, Scan.complete({ metadata: { done: true } })),
          await scanStore.transition(world.scans[1].id, Scan.complete()),
          await scanStore.transition(world.scans[2].id, Scan.fail({ statusMessage: "failed now" }))
        );
        return applied;
      });

      // Assert
      expect(current).toEqual(legacy);
    });

    test("should list the same scans", async () => {
      // Setup
      const world = await seedWorld(22);
      const { projectId } = world;
      const { stores } = await postgresSecretScanningStoresFixture(h);
      const [dal, { scanStore }] = [legacyDAL().scans, stores];
      const alertDAL = secretScanningAlertDALFactory(h.db);
      const before = new Date("2026-05-01");
      const resourceIds = world.resources.map(({ id }) => id);
      const alertInput = { projectId, dataSourceId: world.dataSources[0].id, scanIds: world.scans.map(({ id }) => id) };
      const scanTriggers = [SecretScanningScanTrigger.Push, SecretScanningScanTrigger.PullRequest];

      // Action
      const legacy = {
        stuck: (await dal.findStuck(before, 500)).map(({ resourceName, dataSourceId, ...scan }) => ({
          scan,
          resourceName,
          dataSourceId
        })),
        queued: (await dal.findQueuedHistorical(before, 500)).map(({ id }) => id),
        details: await Promise.all(world.dataSources.map(({ id }) => dal.findWithDetailsByDataSourceId(id))),
        scans: await Promise.all(world.dataSources.map(({ id }) => dal.findByDataSourceId(id))),
        inFlight: await dal.find({
          type: SecretScanningScanType.Historical,
          $in: { resourceId: resourceIds, status: ["queued", "scanning"] }
        }),
        alerts: [
          await alertDAL.findScansByIds(alertInput),
          await alertDAL.findScansByIds({ ...alertInput, scanTriggers })
        ]
      };
      const current = {
        stuck: (await scanStore.listStuck({ before, limit: 500 })).map(({ scan, ...place }) => ({
          scan: scan.toJSON(),
          ...place
        })),
        queued: (await scanStore.listFullScansQueuedBefore({ before, limit: 500 })).map(({ scan }) => scan.id),
        details: await Promise.all(world.dataSources.map(({ id }) => scanStore.listWithDetailsByDataSourceId(id))),
        scans: await Promise.all(
          world.dataSources.map(async ({ id }) => (await scanStore.listByDataSourceId(id)).map((scan) => scan.toJSON()))
        ),
        inFlight: (await scanStore.listInFlightFullScans(resourceIds)).map((scan) => scan.toJSON()),
        alerts: [
          await scanStore.listForAlert(alertInput),
          await scanStore.listForAlert({ ...alertInput, scanTriggers })
        ]
      };

      // Assert
      expect({ ...current, inFlight: sortById(current.inFlight) }).toEqual({
        ...legacy,
        inFlight: sortById(legacy.inFlight)
      });
      expect(current.stuck.length * current.queued.length * current.inFlight.length).toBeGreaterThan(0);
    });
  });

  describe("resources", () => {
    test("should search with the same filters, orders and pages", async () => {
      // Setup
      const world = await seedWorld(31);
      const { stores } = await postgresSecretScanningStoresFixture(h);
      const searches = world.dataSources.flatMap(({ id: dataSourceId }) =>
        Object.values(SecretScanningResourceOrderBy).flatMap((orderBy) =>
          Object.values(OrderByDirection).flatMap((orderDirection) =>
            [{}, { search: "REPO_" }, { search: "%" }, { offset: 1, limit: 1 }].map((page) => ({
              dataSourceId,
              filter: { orderBy, orderDirection, offset: 0, limit: 50, ...page }
            }))
          )
        )
      );

      // Action
      const legacy = await Promise.all(
        searches.map(({ dataSourceId, filter }) =>
          legacyDAL().resources.findWithDetailsByDataSourceId(dataSourceId, filter as never)
        )
      );
      const current = await Promise.all(searches.map((search) => stores.resourceStore.searchWithDetails(search)));

      // Assert
      expect(current).toEqual(legacy);
      expect(current[0].totalCount).toBe(3);
    });

    test("should upsert, lock and rename the same rows", async () => {
      // Setup
      const world = await seedWorld(32);
      const [existing] = world.resources;
      const { dataSourceId, externalId } = existing;
      const added = { dataSourceId, externalId: "added", name: "acme/added" };
      const renamed = { dataSourceId, externalId, name: "acme/renamed" };

      // Action
      const legacy = await runRolledBack(world, async (trx) => {
        const dal = legacyDAL().resources;
        return [
          await dal.upsert([renamed, added], ["externalId", "dataSourceId"], trx),
          (await dal.findByDataSourceIdForUpdate(dataSourceId, undefined, trx)).length,
          await dal.findByDataSourceIdForUpdate(dataSourceId, externalId, trx),
          await dal.updateById(existing.id, { name: "acme/again" }, trx)
        ];
      });
      const current = await runRolledBack(world, async (trx) => {
        const { resourceStore } = buildTransactionStores(trx);
        return [
          await resourceStore.upsertMany([Resource.create(renamed), Resource.create(added)]),
          (await resourceStore.listByDataSourceIdForUpdate({ dataSourceId })).length,
          await resourceStore.listByDataSourceIdForUpdate({ dataSourceId, externalId }),
          await resourceStore.saveName(Resource.restore(existing).rename("acme/again"))
        ];
      });

      // Assert
      expect(current).toEqual(legacy);
    });
  });

  describe("data sources", () => {
    const columnsOf = (dataSource: object | null | undefined) => {
      if (!dataSource) return null;
      const columns = Object.keys(buildDataSourceRecord({ projectId: "", connectionId: null }));
      return Object.fromEntries(Object.entries(dataSource).filter(([column]) => columns.includes(column)));
    };

    test("should find and list the same data sources", async () => {
      // Setup
      const world = await seedWorld(41);
      const { projectId, orgId, dataSources } = world;
      const { stores } = await postgresSecretScanningStoresFixture(h);
      const [dal, { dataSourceStore }] = [legacyDAL().dataSources, stores];
      const alertDAL = secretScanningAlertDALFactory(h.db);
      const ids = dataSources.map(({ id }) => id);

      // Action
      const legacy = [
        await Promise.all(ids.map(async (id) => columnsOf(await dal.findById(id)))),
        await Promise.all(dataSources.map(async ({ name }) => columnsOf(await dal.findOne({ projectId, name })))),
        sortById((await dal.find({ projectId })).map((row) => columnsOf(row) as { id: string })),
        sortById((await dal.findWithDetails({ projectId })) as { id: string }[]).map((row) => ({
          dataSource: columnsOf(row),
          details: {
            lastScannedAt: (row as never as Record<string, unknown>).lastScannedAt,
            lastScanStatus: (row as never as Record<string, unknown>).lastScanStatus,
            lastScanStatusMessage: (row as never as Record<string, unknown>).lastScanStatusMessage,
            unresolvedFindings: (row as never as Record<string, unknown>).unresolvedFindings,
            resourceCount: (row as never as Record<string, unknown>).resourceCount
          }
        })),
        sortById(await alertDAL.findDataSourcesByIds(projectId, ids)),
        await alertDAL.findDataSourceNamesByIds(orgId, ids)
      ];
      const current = [
        await Promise.all(ids.map(async (id) => (await dataSourceStore.findById(id))?.toJSON() ?? null)),
        await Promise.all(
          dataSources.map(async ({ name }) => (await dataSourceStore.findByName({ projectId, name }))?.toJSON() ?? null)
        ),
        sortById((await dataSourceStore.listByProjectId({ projectId })).map((row) => row.toJSON())),
        (await dataSourceStore.listWithDetailsByProjectId({ projectId }))
          .sort((a, b) => a.dataSource.id.localeCompare(b.dataSource.id))
          .map(({ dataSource, details }) => ({ dataSource: dataSource.toJSON(), details })),
        sortById(await dataSourceStore.listByIds({ projectId, ids })).map(({ id, name }) => ({ id, name })),
        await dataSourceStore.findNamesInOrg({ orgId, ids })
      ];

      // Assert
      expect(current).toEqual(legacy);
    });

    test("should create, change and disconnect the same rows", async () => {
      // Setup
      const world = await seedWorld(42);
      const [existing] = world.dataSources;
      const { projectId, connectionId, type, config } = existing;
      const created = DataSource.create({ projectId, connectionId, type, config, name: "created" });
      const settings = { name: "renamed", description: undefined, isScanNewCommitsEnabled: false };
      const encryptedCredentials = Buffer.from("credentials");

      // Action
      const legacy = await runRolledBack(world, async (trx) => {
        const dal = legacyDAL().dataSources;
        const { createdAt, updatedAt, ...columns } = created.toJSON();
        const inserted = await dal.create(columns, trx);
        const saved = await dal.updateById(existing.id, { ...settings, encryptedCredentials }, trx);
        const disconnected = await dal.updateById(existing.id, { isDisconnected: true }, trx);
        await legacyDAL().configs.upsert([{ projectId, content: "first" }], "projectId", trx);
        await legacyDAL().configs.upsert([{ projectId, content: "second" }], "projectId", trx);
        return [columnsOf(inserted), columnsOf(saved), columnsOf(disconnected)];
      });
      const current = await runRolledBack(world, async (trx) => {
        const { dataSourceStore, scanConfigStore } = buildTransactionStores(trx);
        const inserted = await dataSourceStore.insert(created);
        const saved = await dataSourceStore.saveSettings(DataSource.restore(existing), {
          ...settings,
          encryptedCredentials
        });
        await dataSourceStore.markDisconnected(existing.id);
        const disconnected = await dataSourceStore.findById(existing.id);
        await scanConfigStore.save(ScanConfig.create({ projectId, content: "first" }));
        await scanConfigStore.save(ScanConfig.create({ projectId, content: "second" }));
        return [inserted.toJSON(), saved?.toJSON(), disconnected?.toJSON()];
      });

      // Assert
      expect({ rows: current.rows, results: current.results }).toEqual({ rows: legacy.rows, results: legacy.results });
    });

    test("should fail the same when an update sets nothing or the data source is gone", async () => {
      // Setup
      const world = await seedWorld(43);
      const existing = DataSource.restore(world.dataSources[0]);
      const { stores } = await postgresSecretScanningStoresFixture(h);
      const isRejected = (work: Promise<unknown>) =>
        work.then(
          () => false,
          () => true
        );

      // Action
      const legacy = [
        await isRejected(legacyDAL().dataSources.updateById(existing.id, { name: undefined })),
        await isRejected(legacyDAL().findings.updateById(world.findings[0].id, { status: undefined })),
        await isRejected(legacyDAL().dataSources.updateById(randomUUID(), { isDisconnected: true })),
        await isRejected(legacyDAL().dataSources.deleteById(randomUUID())),
        await isRejected(legacyDAL().dataSources.findById("not-a-uuid"))
      ];
      const current = [
        await isRejected(stores.dataSourceStore.saveSettings(existing, { name: undefined })),
        await isRejected(stores.findingStore.saveTriage([world.findings[0].id], { status: undefined })),
        await isRejected(stores.dataSourceStore.markDisconnected(randomUUID())),
        await isRejected(stores.dataSourceStore.deleteById(randomUUID())),
        await isRejected(stores.dataSourceStore.findById("not-a-uuid"))
      ];

      // Assert
      expect(current).toEqual(legacy);
    });
  });

  test("should take the same advisory locks", () => {
    // Setup
    const id = randomUUID();

    // Action
    const lockIds = [SECRET_SCANNING_LOCK_IDS.findingLocations(id), SECRET_SCANNING_LOCK_IDS.findingValues(id)];

    // Assert
    expect(lockIds).toEqual([PgSqlLock.SecretScanningFindingLocations(id), PgSqlLock.SecretScanningFindingValues(id)]);
  });
});
