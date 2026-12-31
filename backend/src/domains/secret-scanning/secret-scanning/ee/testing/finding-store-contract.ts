import { randomUUID } from "node:crypto";

import { DatabaseError } from "@app/lib/errors";
import { OrderByDirection } from "@app/lib/types";

import { TFindingRecord } from "../models/finding";
import { TScanRecord } from "../models/scan";
import { TFindingLocationRow } from "../models/scan-match";
import {
  SecretScanningFindingOrderBy,
  SecretScanningFindingStatus,
  SecretScanningScanStatus
} from "../models/secret-scanning-enums";
import { TFindingFilter, TFindingStore } from "../services/dependencies";
import { failureOf } from "./failure-of";
import { buildLocationRow } from "./row-fixtures";
import { buildScenario, TSecretScanningStoresFixture } from "./secret-scanning-stores-fixture";

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

const filterOf = (overrides: Partial<TFindingFilter> = {}): TFindingFilter => ({
  orderBy: SecretScanningFindingOrderBy.LastDetectedAt,
  orderDirection: OrderByDirection.DESC,
  offset: 0,
  limit: 50,
  ...overrides
});

const { Unresolved, Resolved, FalsePositive, Ignore } = SecretScanningFindingStatus;

export const describeFindingStoreContract = (name: string, setup: () => Promise<TSecretScanningStoresFixture>) => {
  describe(`FindingStore contract: ${name}`, () => {
    const setupScenario = async () => {
      const fixture = await setup();
      const given = buildScenario(fixture);
      const { id: dataSourceId, projectId } = await given.dataSource();
      const newScan = async () => given.scan({ resourceId: (await given.resource({ dataSourceId })).id });
      const scan = await newScan();
      const persist = (of: TScanRecord, rows: TFindingLocationRow[]) =>
        fixture.inTransaction((stores) =>
          stores.findingStore.persistLocations({ projectId, resourceId: of.resourceId, scanId: of.id, rows })
        );
      const { findingStore } = fixture.stores;
      return { ...fixture, findingStore, given, dataSourceId, projectId, newScan, scan, persist };
    };

    describe("FindingStore locks", () => {
      test("should refuse to lock outside a transaction, where no lock would hold", async () => {
        // Setup
        const { findingStore, projectId, dataSourceId, scan } = await setupScenario();
        const [scope, id] = [{ projectId, dataSourceId }, randomUUID()];
        const { id: scanId, resourceId } = scan;

        // Action
        const calls = await Promise.allSettled([
          findingStore.persistLocations({ projectId, resourceId, scanId, rows: [buildLocationRow()] }),
          findingStore.detachResources(scope),
          findingStore.detachResourcesBatch(scope, 10),
          findingStore.findByIdOrLocationIdForUpdate(id),
          findingStore.listByIdsOrLocationIdsForUpdate({ resourceId, ids: [id] })
        ]);

        // Assert
        const refusal = expect.objectContaining({
          message: expect.stringContaining("must run inside a transaction") as string
        }) as Error;
        expect(calls.map(failureOf)).toEqual(calls.map(() => refusal));
      });
    });

    describe("FindingStore lookups", () => {
      test("should fail on an ID that is no UUID", async () => {
        // Setup
        const { findingStore, inTransaction, projectId, scan } = await setupScenario();
        const { resourceId } = scan;
        const id = "not-a-uuid";

        // Action
        const lookups = await Promise.allSettled([
          findingStore.findByIdWithDetails(id),
          findingStore.countByScanId(id),
          findingStore.countNewUnresolvedByScanId(id),
          findingStore.searchByProjectId({ projectId, filter: filterOf({ scanId: id }) }),
          findingStore.listLocations({ findingId: id, offset: 0, limit: 10 }),
          findingStore.listScannedLocations({ resourceId: id, fingerprints: ["a"] }),
          findingStore.listResourcesOfFindings([id]),
          findingStore.saveTriage([id], { status: Ignore }),
          inTransaction((stores) => stores.findingStore.findByIdOrLocationIdForUpdate(id)),
          inTransaction((stores) => stores.findingStore.listByIdsOrLocationIdsForUpdate({ resourceId, ids: [id] })),
          inTransaction((stores) => stores.findingStore.detachResources({ projectId, resourceIds: [id] }))
        ]);

        // Assert
        expect(lookups.map(failureOf)).toEqual(lookups.map(() => expect.any(DatabaseError) as DatabaseError));
      });
    });

    describe("FindingStore.persistLocations", () => {
      test("should save nothing when the resource or the scan is gone", async () => {
        // Setup
        const { findingStore, projectId, scan, persist } = await setupScenario();

        // Action
        const saves = await Promise.allSettled([
          persist({ ...scan, resourceId: randomUUID() }, [buildLocationRow()]),
          persist({ ...scan, id: randomUUID() }, [buildLocationRow()])
        ]);

        // Assert
        expect(saves.map(failureOf)).toEqual(saves.map(() => expect.any(DatabaseError) as DatabaseError));
        expect(await findingStore.countByProjectId({ projectId })).toBe(0);
      });

      test("should create one finding per value, holding its first place", async () => {
        // Setup
        const { findingStore, scan, persist } = await setupScenario();
        const first = buildLocationRow({ rule: "aws-key", details: { author: "first" } });
        const second = buildLocationRow({ secretFindingBlindIndex: first.secretFindingBlindIndex });

        // Action
        const { scannedLocations, reopenedFindings } = await persist(scan, [first, second]);

        // Assert
        const [{ id }] = scannedLocations;
        expect(scannedLocations).toEqual(
          [first, second].map(({ fingerprint, rule, details }) => ({
            id,
            status: Unresolved,
            fingerprint,
            rule,
            details,
            isNew: true
          }))
        );
        expect(reopenedFindings).toEqual([]);
        expect(await findingStore.findByIdWithDetails(id)).toMatchObject({
          ...first,
          resourceId: scan.resourceId,
          scanId: scan.id,
          createdByScanId: scan.id,
          status: Unresolved,
          locationCount: 2
        });
      });

      test("should give each place without a value its own finding", async () => {
        // Setup
        const { scan, persist } = await setupScenario();
        const rows = [
          buildLocationRow({ secretFindingBlindIndex: null }),
          buildLocationRow({ secretFindingBlindIndex: null })
        ];

        // Action
        const { scannedLocations } = await persist(scan, rows);

        // Assert
        expect(new Set(scannedLocations.map(({ id }) => id)).size).toBe(2);
      });

      test("should change nothing when a scan matches a place again", async () => {
        // Setup
        const { findingStore, scan, persist, given } = await setupScenario();
        const row = buildLocationRow();
        const [{ id }] = (await persist(scan, [row])).scannedLocations;
        await findingStore.saveTriage([id], { status: Resolved });
        const before = await findingStore.findByIdWithDetails(id);
        const rescan = await given.scan({ resourceId: scan.resourceId });

        // Action
        const { scannedLocations, reopenedFindings } = await persist(rescan, [row]);

        // Assert
        expect(scannedLocations).toMatchObject([{ id, status: Resolved, isNew: false }]);
        expect(reopenedFindings).toEqual([]);
        expect(await findingStore.findByIdWithDetails(id)).toEqual(before);
      });

      test("should save a place once when a scan reports it twice", async () => {
        // Setup
        const { findingStore, scan, persist } = await setupScenario();
        const row = buildLocationRow();

        // Action
        const { scannedLocations } = await persist(scan, [row, row]);

        // Assert
        expect(scannedLocations).toHaveLength(2);
        expect(await findingStore.countByScanId(scan.id)).toEqual({ locations: 1, findings: 1, unresolvedFindings: 1 });
      });

      test("should reopen a resolved finding whose value turns up in another resource", async () => {
        // Setup
        const { findingStore, scan, newScan, persist } = await setupScenario();
        const row = buildLocationRow();
        const [{ id }] = (await persist(scan, [row])).scannedLocations;
        await findingStore.saveTriage([id], { status: Resolved, resolvedAt: new Date(), triageComment: "rotated" });

        // Action
        const { scannedLocations, reopenedFindings } = await persist(await newScan(), [row]);

        // Assert
        expect(scannedLocations).toMatchObject([{ id, status: Unresolved, isNew: true }]);
        expect(reopenedFindings).toEqual([{ id, rule: row.rule }]);
        expect(await findingStore.findByIdWithDetails(id)).toMatchObject({
          status: Unresolved,
          resolvedAt: null,
          triageComment: "rotated",
          locationCount: 2
        });
      });

      test.each([FalsePositive, Ignore])("should only add the place to a finding that is %s", async (status) => {
        // Setup
        const { findingStore, scan, newScan, persist } = await setupScenario();
        const row = buildLocationRow();
        const [{ id }] = (await persist(scan, [row])).scannedLocations;
        await findingStore.saveTriage([id], { status });

        // Action
        const { scannedLocations, reopenedFindings } = await persist(await newScan(), [row]);

        // Assert
        expect(scannedLocations).toMatchObject([{ id, status, isNew: true }]);
        expect(reopenedFindings).toEqual([]);
        expect(await findingStore.findByIdWithDetails(id)).toMatchObject({ status, locationCount: 2 });
      });

      test("should not share a value's finding with another project", async () => {
        // Setup
        const { stores, given, scan, persist } = await setupScenario();
        const row = buildLocationRow();
        const elsewhere = await given.scan();
        const resource = (await stores.resourceStore.findById(elsewhere.resourceId))!;
        const { projectId } = (await stores.dataSourceStore.findById(resource.dataSourceId))!;
        const other = await given.locatedFinding(elsewhere, { secretFindingBlindIndex: row.secretFindingBlindIndex });

        // Action
        const { scannedLocations } = await persist(scan, [row]);

        // Assert
        expect(scannedLocations[0].id).not.toBe(other.id);
        expect(await stores.findingStore.countByProjectId({ projectId })).toBe(1);
      });

      test("should give the value's places to its oldest finding when it has several", async () => {
        // Setup
        const { given, scan, newScan, persist } = await setupScenario();
        const { secretFindingBlindIndex, ...row } = buildLocationRow();
        await given.locatedFinding(scan, { secretFindingBlindIndex, createdAt: daysAgo(1) });
        const oldest = await given.locatedFinding(scan, { secretFindingBlindIndex, createdAt: daysAgo(2) });

        // Action
        const { scannedLocations } = await persist(await newScan(), [{ ...row, secretFindingBlindIndex }]);

        // Assert
        expect(scannedLocations).toMatchObject([{ id: oldest.id, isNew: true }]);
      });
    });

    describe("FindingStore.persistLocations on findings with no blind index", () => {
      const rowAt = ({ fingerprint }: TFindingRecord, secretFindingBlindIndex: string) =>
        buildLocationRow({ fingerprint, secretFindingBlindIndex });

      test("should give a finding the value a scan matched at its place", async () => {
        // Setup
        const { findingStore, given, scan, persist } = await setupScenario();
        const finding = await given.locatedFinding(scan, { status: Resolved });

        // Action
        const { scannedLocations, reopenedFindings } = await persist(scan, [rowAt(finding, "value")]);

        // Assert
        expect(scannedLocations).toMatchObject([{ id: finding.id, status: Resolved, isNew: false }]);
        expect(reopenedFindings).toEqual([]);
        expect(await findingStore.findByIdWithDetails(finding.id)).toMatchObject({
          secretFindingBlindIndex: "value",
          status: Resolved
        });
      });

      test("should merge a value's findings into the oldest with the safest status and every note", async () => {
        // Setup
        const { stores, given, scan, persist } = await setupScenario();
        const oldest = await given.locatedFinding(scan, {
          status: FalsePositive,
          triageComment: "test key",
          triagedAt: new Date("2026-01-02T00:00:00Z"),
          createdAt: daysAgo(9),
          lastDetectedAt: daysAgo(9)
        });
        const open = await given.locatedFinding(scan, { createdAt: daysAgo(3), lastDetectedAt: daysAgo(1) });

        // Action
        const { scannedLocations } = await persist(scan, [rowAt(open, "value"), rowAt(oldest, "value")]);

        // Assert
        const { name: resourceName } = (await stores.resourceStore.findById(scan.resourceId))!;
        expect(scannedLocations.map(({ id, status }) => ({ id, status }))).toEqual([
          { id: oldest.id, status: Unresolved },
          { id: oldest.id, status: Unresolved }
        ]);
        expect(await stores.findingStore.findByIdWithDetails(open.id)).toBeNull();
        expect(await stores.findingStore.findByIdWithDetails(oldest.id)).toMatchObject({
          status: Unresolved,
          triageComment: `Merged from ${resourceName}: false positive on 2026-01-02: test key`,
          triagedAt: null,
          createdAt: oldest.createdAt,
          lastDetectedAt: open.lastDetectedAt,
          locationCount: 2
        });
      });

      test("should still find a merged-away finding by its own ID", async () => {
        // Setup
        const { inTransaction, given, scan, persist } = await setupScenario();
        const kept = await given.locatedFinding(scan, { createdAt: daysAgo(2) });
        const merged = await given.finding(scan, { createdAt: daysAgo(1) });
        await given.location(scan, merged.id, { fingerprint: merged.fingerprint, createdAt: daysAgo(1) });
        const newerPlace = await given.location(scan, merged.id);

        // Action
        await persist(scan, [rowAt(kept, "value"), rowAt(merged, "value")]);

        // Assert
        const [found, listed, placeHolder] = await inTransaction(async ({ findingStore }) => [
          await findingStore.findByIdOrLocationIdForUpdate(merged.id),
          await findingStore.listByIdsOrLocationIdsForUpdate({ resourceId: scan.resourceId, ids: [merged.id] }),
          await findingStore.findByIdOrLocationIdForUpdate(newerPlace.id)
        ]);
        expect([found?.id, listed[0].id, placeHolder?.id]).toEqual([kept.id, kept.id, kept.id]);
      });

      test("should reopen a resolved finding merged into one the same scan just created", async () => {
        // Setup
        const { findingStore, given, scan, persist } = await setupScenario();
        const old = await given.locatedFinding(scan, { status: Resolved, triageComment: "rotated" });
        const rescan = await given.scan({ resourceId: scan.resourceId });
        const [{ id }] = (await persist(rescan, [buildLocationRow({ secretFindingBlindIndex: "value" })]))
          .scannedLocations;

        // Action
        const { scannedLocations, reopenedFindings } = await persist(rescan, [rowAt(old, "value")]);

        // Assert
        expect(scannedLocations).toMatchObject([{ id, status: Unresolved, isNew: false }]);
        expect(reopenedFindings.map((finding) => finding.id)).toEqual([id]);
        expect(await findingStore.findByIdWithDetails(id)).toMatchObject({
          status: Unresolved,
          triageComment: "rotated"
        });
      });
    });

    describe("FindingStore.persistLocations giving a merged-away finding's ID to a place", () => {
      const secretFindingBlindIndex = "merged-value";

      const idByFingerprint = async (findingStore: TFindingStore, findingId: string) => {
        const { locations } = await findingStore.listLocations({ findingId, offset: 0, limit: 50 });
        return new Map(locations.map(({ id, fingerprint }) => [fingerprint, id]));
      };

      test("should settle places saved at the same time by ID", async () => {
        // Setup
        const { findingStore, given, scan, persist } = await setupScenario();
        const winner = await given.locatedFinding(scan, { createdAt: daysAgo(3) });
        const loser = await given.finding(scan, { createdAt: daysAgo(2) });
        const createdAt = daysAgo(1);
        const [lowId, highId] = [randomUUID(), randomUUID()].sort();
        const high = await given.location(scan, loser.id, { id: highId, createdAt });
        const low = await given.location(scan, loser.id, { id: lowId, createdAt });

        // Action
        await persist(
          scan,
          [winner, high].map(({ fingerprint }) => buildLocationRow({ fingerprint, secretFindingBlindIndex }))
        );

        // Assert
        const ids = await idByFingerprint(findingStore, winner.id);
        expect(ids.get(low.fingerprint)).toBe(loser.id);
        expect(ids.get(high.fingerprint)).toBe(highId);
      });

      test("should not give an ID that a place already has", async () => {
        // Setup
        const { findingStore, given, scan, persist } = await setupScenario();
        const winner = await given.finding(scan, { createdAt: daysAgo(3) });
        const loser = await given.locatedFinding(scan, { createdAt: daysAgo(2) });
        const holder = await given.location(scan, winner.id, { id: loser.id });
        const [{ id: ownId }] = (await findingStore.listLocations({ findingId: loser.id, offset: 0, limit: 1 }))
          .locations;

        // Action
        await persist(
          scan,
          [holder, loser].map(({ fingerprint }) => buildLocationRow({ fingerprint, secretFindingBlindIndex }))
        );

        // Assert
        expect(await idByFingerprint(findingStore, winner.id)).toEqual(
          new Map([
            [holder.fingerprint, loser.id],
            [loser.fingerprint, ownId]
          ])
        );
      });
    });

    describe("FindingStore.detachResources", () => {
      test("should settle places saved at the same time by ID", async () => {
        // Setup
        const { findingStore, inTransaction, given, projectId, newScan, scan } = await setupScenario();
        const finding = await given.locatedFinding(scan);
        const createdAt = daysAgo(1);
        const [lowId, highId] = [randomUUID(), randomUUID()].sort();
        await given.location(await newScan(), finding.id, { id: highId, createdAt });
        const next = await given.location(await newScan(), finding.id, { id: lowId, createdAt });

        // Action
        await inTransaction((stores) =>
          stores.findingStore.detachResources({ projectId, resourceIds: [scan.resourceId] })
        );

        // Assert
        const { resourceId, scanId, fingerprint } = next;
        expect(await findingStore.findByIdWithDetails(finding.id)).toMatchObject({ resourceId, scanId, fingerprint });
      });

      test("should point a finding found elsewhere at a completed scan's place, and delete the rest", async () => {
        // Setup
        const { findingStore, inTransaction, given, dataSourceId, projectId, scan } = await setupScenario();
        const elsewhere = async (status: SecretScanningScanStatus) =>
          given.scan({ status, resourceId: (await given.resource({ dataSourceId })).id });
        const failed = await elsewhere(SecretScanningScanStatus.Failed);
        const completed = await elsewhere(SecretScanningScanStatus.Completed);
        const shared = await given.locatedFinding(scan);
        await given.location(failed, shared.id, { createdAt: daysAgo(2) });
        const place = await given.location(completed, shared.id, { createdAt: daysAgo(1) });
        const only = await given.locatedFinding(scan);

        // Action
        await inTransaction((stores) =>
          stores.findingStore.detachResources({ projectId, resourceIds: [scan.resourceId] })
        );

        // Assert
        const { resourceId, scanId, fingerprint } = place;
        const kept = await findingStore.findByIdWithDetails(shared.id);
        expect(kept).toMatchObject({ resourceId, scanId, fingerprint, locationCount: 2 });
        expect(await findingStore.findByIdWithDetails(only.id)).toBeNull();
      });

      test("should keep the finding's own place when only another resource is detached", async () => {
        // Setup
        const { findingStore, inTransaction, given, projectId, newScan, scan } = await setupScenario();
        const other = await newScan();
        const finding = await given.locatedFinding(scan);
        await given.location(other, finding.id);

        // Action
        await inTransaction((stores) =>
          stores.findingStore.detachResources({ projectId, resourceIds: [other.resourceId] })
        );

        // Assert
        const { resourceId, scanId, fingerprint } = finding;
        const kept = await findingStore.findByIdWithDetails(finding.id);
        expect(kept).toMatchObject({ resourceId, scanId, fingerprint, locationCount: 1 });
      });

      test("should take every resource of a data source, and a finding saved before locations existed", async () => {
        // Setup
        const { findingStore, inTransaction, given, projectId, dataSourceId, newScan, scan } = await setupScenario();
        await given.finding(scan);
        await given.locatedFinding(await newScan());

        // Action
        await inTransaction((stores) => stores.findingStore.detachResources({ projectId, dataSourceId }));

        // Assert
        expect(await findingStore.countByProjectId({ projectId })).toBe(0);
      });
    });

    describe("FindingStore.detachResourcesBatch", () => {
      test("should take up to the limit until none are left", async () => {
        // Setup
        const { inTransaction, given, projectId, dataSourceId, scan } = await setupScenario();
        await given.locatedFinding(scan);
        await given.locatedFinding(scan);
        await given.locatedFinding(scan);
        const detach = () =>
          inTransaction(({ findingStore }) => findingStore.detachResourcesBatch({ projectId, dataSourceId }, 2));

        // Action
        const counts = [await detach(), await detach(), await detach()];

        // Assert
        expect(counts).toEqual([2, 1, 0]);
      });
    });

    describe("FindingStore.listByIdsOrLocationIdsForUpdate", () => {
      test("should list the findings with a place in the resource, in ID order", async () => {
        // Setup
        const { inTransaction, given, newScan, scan } = await setupScenario();
        const located = await given.locatedFinding(scan);
        const unlocated = await given.finding(scan);
        const elsewhere = await given.locatedFinding(await newScan());
        const ids = [located.id, unlocated.id, elsewhere.id];

        // Action
        const findings = await inTransaction(({ findingStore }) =>
          findingStore.listByIdsOrLocationIdsForUpdate({ resourceId: scan.resourceId, ids })
        );

        // Assert
        expect(findings.map(({ id }) => id)).toEqual([located.id, unlocated.id].sort());
      });
    });

    describe("FindingStore.saveTriage", () => {
      test("should write the changes to every finding and leave undefined columns alone", async () => {
        // Setup
        const { findingStore, given, scan, newUserId } = await setupScenario();
        const [first, second] = [
          await given.finding(scan, { triageComment: "kept" }),
          await given.finding(scan, { triageComment: "kept" })
        ];
        const untouched = await given.finding(scan);
        const changes = { status: Ignore, triagedAt: new Date(), triagedByUserId: await newUserId() };

        // Action
        await findingStore.saveTriage([first.id, second.id], { ...changes, triageComment: undefined });

        // Assert
        const [savedFirst, savedSecond, savedUntouched] = await Promise.all(
          [first, second, untouched].map(({ id }) => findingStore.findByIdWithDetails(id))
        );
        expect([savedFirst, savedSecond]).toMatchObject([
          { ...changes, triageComment: "kept" },
          { ...changes, triageComment: "kept" }
        ]);
        expect(savedUntouched?.status).toBe(Unresolved);
      });

      test("should fail when no change is given", async () => {
        // Setup
        const { findingStore, given, scan } = await setupScenario();
        const { id } = await given.finding(scan);

        // Action
        const saving = findingStore.saveTriage([id], { status: undefined });

        // Assert
        await expect(saving).rejects.toThrow();
      });
    });

    describe("FindingStore.countByScanId", () => {
      test("should count the scan's own places and the findings they belong to", async () => {
        // Setup
        const { findingStore, given, scan, newScan } = await setupScenario();
        const open = await given.locatedFinding(scan);
        await given.location(scan, open.id);
        await given.location(await newScan(), open.id);
        await given.locatedFinding(scan, { status: Ignore });
        await given.finding(scan);

        // Action
        const counts = await findingStore.countByScanId(scan.id);

        // Assert
        expect(counts).toEqual({ locations: 3, findings: 2, unresolvedFindings: 1 });
      });
    });

    describe("FindingStore.countNewUnresolvedByScanId", () => {
      test("should count only open findings the scan created since it began", async () => {
        // Setup
        const { findingStore, given, scan } = await setupScenario();
        const createdAt = new Date(scan.createdAt.getTime() + 1000);
        await given.finding(scan, { createdAt });
        await given.finding(scan, { createdAt, status: Resolved });
        await given.finding(scan, { createdAt, createdByScanId: null });
        await given.finding(scan, { createdAt: daysAgo(1) });

        // Action
        const count = await findingStore.countNewUnresolvedByScanId(scan.id);

        // Assert
        expect(count).toBe(1);
      });

      test("should count a finding saved by the scan, whose created time the store sets after the scan's", async () => {
        // Setup
        const { findingStore, stores, scan, persist, given } = await setupScenario();
        const rescan = await given.scan({ resourceId: scan.resourceId, createdAt: daysAgo(1) });
        await persist(rescan, [buildLocationRow(), buildLocationRow()]);

        // Action
        const count = await findingStore.countNewUnresolvedByScanId(rescan.id);

        // Assert
        expect(count).toBe(2);
        expect(await stores.findingStore.countNewUnresolvedByScanId(randomUUID())).toBe(0);
      });
    });

    describe("FindingStore.countByProjectId", () => {
      test("should count the project's findings, or those with the status", async () => {
        // Setup
        const { findingStore, given, scan, projectId } = await setupScenario();
        await given.finding(scan);
        await given.finding(scan, { status: Ignore });
        await given.finding(await given.scan());

        // Action
        const [all, ignored] = await Promise.all([
          findingStore.countByProjectId({ projectId }),
          findingStore.countByProjectId({ projectId, status: Ignore })
        ]);

        // Assert
        expect([all, ignored]).toEqual([2, 1]);
      });
    });

    describe("FindingStore.searchByProjectId", () => {
      test("should filter by status, resource, data source and scan", async () => {
        // Setup
        const { findingStore, given, scan, newScan, dataSourceId, projectId } = await setupScenario();
        const other = await newScan();
        const shared = await given.locatedFinding(scan);
        await given.location(other, shared.id);
        const unlocated = await given.finding(other, { status: Ignore });
        const idsOf = async (filter: Partial<TFindingFilter>) => {
          const { findings, totalCount } = await findingStore.searchByProjectId({
            projectId,
            filter: filterOf(filter)
          });
          expect(totalCount).toBe(findings.length);
          return findings.map(({ id }) => id).sort();
        };

        // Action
        const found = {
          byStatus: await idsOf({ status: Ignore }),
          byResource: await idsOf({ resourceId: other.resourceId }),
          byDataSource: await idsOf({ dataSourceId }),
          byOtherDataSource: await idsOf({ dataSourceId: (await given.dataSource()).id }),
          byScan: await idsOf({ scanId: other.id })
        };

        // Assert
        const both = [shared.id, unlocated.id].sort();
        expect(found).toEqual({
          byStatus: [unlocated.id],
          byResource: both,
          byDataSource: both,
          byOtherDataSource: [],
          byScan: [shared.id]
        });
      });

      // Every order differs from the others, and from their reverses.
      test.each([
        [SecretScanningFindingOrderBy.LastDetectedAt, "abcd"],
        [SecretScanningFindingOrderBy.CreatedAt, "badc"],
        [SecretScanningFindingOrderBy.Rule, "cadb"],
        [SecretScanningFindingOrderBy.ResourceName, "dbac"],
        [SecretScanningFindingOrderBy.Author, "bdca"],
        [SecretScanningFindingOrderBy.Status, "acbd"],
        [SecretScanningFindingOrderBy.LocationCount, "dacb"]
      ])("should order by %s in both directions", async (orderBy, expected) => {
        // Setup
        const { findingStore, given, dataSourceId, projectId } = await setupScenario();
        const seedFinding = async (
          { repo, detected, created, places }: Record<"repo" | "detected" | "created" | "places", number>,
          overrides: Partial<TFindingRecord>
        ) => {
          const { id: resourceId } = await given.resource({ dataSourceId, name: `repo-${repo}` });
          const scan = await given.scan({ resourceId });
          const times = { lastDetectedAt: daysAgo(10 - detected), createdAt: daysAgo(20 - created) };
          const finding = await given.finding(scan, { ...overrides, ...times });
          for (let index = 0; index < places; index += 1) {
            // eslint-disable-next-line no-await-in-loop
            await given.location(scan, finding.id);
          }
          return finding.id;
        };
        const nameById = new Map([
          [
            await seedFinding(
              { detected: 1, created: 0, repo: 1, places: 3 },
              { rule: "rule-3", status: FalsePositive, details: { author: "author-0" } }
            ),
            "b"
          ],
          [
            await seedFinding(
              { detected: 3, created: 2, repo: 0, places: 0 },
              { rule: "rule-2", status: Ignore, details: { author: "author-1" } }
            ),
            "d"
          ],
          [
            await seedFinding(
              { detected: 0, created: 1, repo: 2, places: 1 },
              { rule: "rule-1", status: Unresolved, details: {} }
            ),
            "a"
          ],
          [
            await seedFinding(
              { detected: 2, created: 3, repo: 3, places: 2 },
              { rule: "rule-0", status: Resolved, details: { author: "author-2" } }
            ),
            "c"
          ]
        ]);
        const search = async (orderDirection: OrderByDirection) => {
          const filter = filterOf({ orderBy, orderDirection });
          const { findings } = await findingStore.searchByProjectId({ projectId, filter });
          return findings.map(({ id }) => nameById.get(id));
        };

        // Action
        const [ascending, descending] = [await search(OrderByDirection.ASC), await search(OrderByDirection.DESC)];

        // Assert
        expect(ascending).toEqual([...expected]);
        expect(descending).toEqual([...expected].reverse());
      });

      test("should order a finding with no author as the largest", async () => {
        // Setup
        const { findingStore, given, scan, projectId } = await setupScenario();
        const missing = await given.finding(scan, { details: {} });
        const last = await given.finding(scan, { details: { author: "zoe" } });
        const first = await given.finding(scan, { details: { author: "ada" } });
        const none = await given.finding(scan, { details: { author: null } });
        const search = async (orderDirection: OrderByDirection) => {
          const filter = filterOf({ orderBy: SecretScanningFindingOrderBy.Author, orderDirection });
          return (await findingStore.searchByProjectId({ projectId, filter })).findings.map(({ id }) => id);
        };

        // Action
        const [ascending, descending] = [await search(OrderByDirection.ASC), await search(OrderByDirection.DESC)];

        // Assert
        const withoutAuthor = [missing.id, none.id].sort();
        expect(ascending).toEqual([first.id, last.id, ...withoutAuthor]);
        expect(descending).toEqual([...withoutAuthor.reverse(), last.id, first.id]);
      });

      test("should page with ties settled by ID and count every match", async () => {
        // Setup
        const { findingStore, given, scan, projectId } = await setupScenario();
        const findings = [await given.finding(scan), await given.finding(scan), await given.finding(scan)];
        const filter = filterOf({
          orderBy: SecretScanningFindingOrderBy.Rule,
          orderDirection: OrderByDirection.ASC,
          offset: 1,
          limit: 1
        });

        // Action
        const page = await findingStore.searchByProjectId({ projectId, filter });

        // Assert
        expect(page.findings.map(({ id }) => id)).toEqual([findings.map(({ id }) => id).sort()[1]]);
        expect(page.totalCount).toBe(3);
      });

      test("should put the resource the filter asked for first", async () => {
        // Setup
        const { findingStore, given, scan, newScan, projectId } = await setupScenario();
        const other = await newScan();
        const finding = await given.locatedFinding(scan);
        await given.location(scan, finding.id);
        await given.location(other, finding.id);
        const firstOf = async (filter: Partial<TFindingFilter>) => {
          const { findings } = await findingStore.searchByProjectId({ projectId, filter: filterOf(filter) });
          return findings[0].resources[0].id;
        };

        // Action
        const [byDefault, byResource, byScan] = [
          await firstOf({}),
          await firstOf({ resourceId: other.resourceId }),
          await firstOf({ scanId: other.id })
        ];

        // Assert
        expect([byDefault, byResource, byScan]).toEqual([scan.resourceId, other.resourceId, other.resourceId]);
      });
    });

    describe("FindingStore.findByIdWithDetails", () => {
      test("should describe where the finding is, and the resource it names when it has no locations", async () => {
        // Setup
        const { stores, findingStore, given, scan, projectId } = await setupScenario();
        const { name: resourceName, dataSourceId } = (await stores.resourceStore.findById(scan.resourceId))!;
        const { name: dataSourceName, type: dataSourceType } = (await stores.dataSourceStore.findById(dataSourceId))!;
        const [located, unlocated] = [await given.locatedFinding(scan), await given.finding(scan)];

        // Action
        const [withLocation, withoutLocation] = await Promise.all([
          findingStore.findByIdWithDetails(located.id),
          findingStore.findByIdWithDetails(unlocated.id)
        ]);

        // Assert
        const place = { dataSourceId, dataSourceName, dataSourceType };
        const resource = { id: scan.resourceId, name: resourceName, ...place };
        const details = (locationCount: number) => ({
          ...place,
          projectId,
          resourceName,
          locationCount,
          resources: [{ ...resource, locationCount }],
          updatedAt: expect.any(Date) as Date
        });
        expect(withLocation).toEqual({ ...located, ...details(1) });
        expect(withoutLocation).toEqual({ ...unlocated, ...details(0) });
      });

      test("should return null when the finding is gone", async () => {
        // Setup
        const { findingStore } = await setupScenario();

        // Action
        const found = await findingStore.findByIdWithDetails(randomUUID());

        // Assert
        expect(found).toBeNull();
      });
    });

    describe("FindingStore.listLocations", () => {
      test("should settle places saved at the same time by ID", async () => {
        // Setup
        const { findingStore, given, scan } = await setupScenario();
        const { id: findingId } = await given.finding(scan);
        const createdAt = daysAgo(1);
        const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
        await given.location(scan, findingId, { id: ids[1], createdAt });
        await given.location(scan, findingId, { id: ids[2], createdAt });
        await given.location(scan, findingId, { id: ids[0], createdAt });

        // Action
        const { locations } = await findingStore.listLocations({ findingId, offset: 0, limit: 10 });

        // Assert
        expect(locations.map(({ id }) => id)).toEqual([ids[2], ids[1], ids[0]]);
      });

      test("should list the finding's places newest first, by resource when given one", async () => {
        // Setup
        const { stores, findingStore, given, scan, newScan } = await setupScenario();
        const { id: findingId } = await given.finding(scan);
        const old = await given.location(scan, findingId, { createdAt: daysAgo(3) });
        const newest = await given.location(await newScan(), findingId, { createdAt: daysAgo(1) });
        const middle = await given.location(scan, findingId, { createdAt: daysAgo(2) });

        // Action
        const [page, inResource] = await Promise.all([
          findingStore.listLocations({ findingId, offset: 0, limit: 2 }),
          findingStore.listLocations({ findingId, resourceId: scan.resourceId, offset: 0, limit: 10 })
        ]);

        // Assert
        const { name: resourceName } = (await stores.resourceStore.findById(scan.resourceId))!;
        expect(page.locations.map(({ id }) => id)).toEqual([newest.id, middle.id]);
        expect(page.totalCount).toBe(3);
        expect(inResource).toEqual({
          locations: [
            { ...middle, resourceName },
            { ...old, resourceName }
          ],
          totalCount: 2
        });
      });
    });

    describe("FindingStore.listScannedLocations", () => {
      test("should give the resource's places with their finding's status, none of them new", async () => {
        // Setup
        const { findingStore, given, scan, newScan } = await setupScenario();
        const { id, fingerprint, rule, details } = await given.locatedFinding(scan, { status: Ignore });
        const elsewhere = await given.locatedFinding(await newScan());

        // Action
        const locations = await findingStore.listScannedLocations({
          resourceId: scan.resourceId,
          fingerprints: [fingerprint, elsewhere.fingerprint]
        });

        // Assert
        expect(locations).toEqual([{ id, status: Ignore, fingerprint, rule, details, isNew: false }]);
      });
    });

    describe("FindingStore.listResourcesOfFindings", () => {
      test("should list each resource a finding has a place in once", async () => {
        // Setup
        const { stores, findingStore, given, scan } = await setupScenario();
        const { id: findingId } = await given.locatedFinding(scan);
        await given.location(scan, findingId);

        // Action
        const [resources, none] = await Promise.all([
          findingStore.listResourcesOfFindings([findingId]),
          findingStore.listResourcesOfFindings([])
        ]);

        // Assert
        const { id, name: resourceName } = (await stores.resourceStore.findById(scan.resourceId))!;
        expect(resources).toEqual([{ findingId, id, name: resourceName }]);
        expect(none).toEqual([]);
      });
    });
  });
};
