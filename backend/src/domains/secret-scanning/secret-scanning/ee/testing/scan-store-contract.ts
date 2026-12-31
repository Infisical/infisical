import { randomUUID } from "node:crypto";

import { DatabaseError } from "@app/lib/errors";

import { Scan } from "../models/scan";
import {
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../models/secret-scanning-enums";
import { failureOf } from "./failure-of";
import { buildScanRecord } from "./row-fixtures";
import { buildScenario, TSecretScanningStoresFixture } from "./secret-scanning-stores-fixture";

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);

export const describeScanStoreContract = (name: string, setup: () => Promise<TSecretScanningStoresFixture>) => {
  describe(`ScanStore contract: ${name}`, () => {
    const setupScenario = async () => {
      const fixture = await setup();
      const given = buildScenario(fixture);
      const dataSource = await given.dataSource();
      const resource = await given.resource({ dataSourceId: dataSource.id });
      return { ...fixture, scanStore: fixture.stores.scanStore, given, dataSource, resource };
    };

    describe("ScanStore.insertMany", () => {
      test("should save every scan as it was created", async () => {
        // Setup
        const { scanStore, resource, newUserId } = await setupScenario();
        const [trigger, triggeredByUserId] = [SecretScanningScanTrigger.Manual, await newUserId()];
        const full = Scan.createFull({ resourceId: resource.id, trigger, triggeredByUserId });
        const reported = Scan.createReported({
          id: randomUUID(),
          resourceId: resource.id,
          trigger: SecretScanningScanTrigger.PullRequest,
          metadata: { pullRequest: 7 }
        });

        // Action
        const saved = await scanStore.insertMany([full, reported]);

        // Assert
        const expected = [full, reported].map((scan) => ({ ...scan.toJSON(), createdAt: expect.any(Date) as Date }));
        expect(saved.map((scan) => scan.toJSON())).toEqual(expected);
        expect(await scanStore.findById(reported.id)).toEqual(saved[1]);
      });

      test("should save a scan as not started, whatever it holds", async () => {
        // Setup
        const { scanStore, resource } = await setupScenario();
        const at = hoursAgo(1);
        const scan = Scan.restore({
          ...buildScanRecord({ resourceId: resource.id, statusMessage: "failed", createdAt: at, startedAt: at }),
          lastScannedCommit: "abc",
          lastScannedCommitDigest: "digest",
          progressUpdatedAt: at,
          completedAt: at
        });

        // Action
        const [saved] = await scanStore.insertMany([scan]);

        // Assert
        expect(saved.toJSON()).toEqual({
          ...scan.toJSON(),
          statusMessage: null,
          createdAt: expect.any(Date) as Date,
          startedAt: null,
          lastScannedCommit: null,
          lastScannedCommitDigest: null,
          progressUpdatedAt: null,
          completedAt: null
        });
        expect(saved.createdAt.getTime()).toBeGreaterThan(at.getTime());
      });

      test("should save nothing when an ID is used or a resource is missing", async () => {
        // Setup
        const { scanStore, given, dataSource, resource } = await setupScenario();
        const existing = await given.scan({ resourceId: resource.id });
        const scan = Scan.createForPush({ resourceId: resource.id });
        const orphan = Scan.createForPush({ resourceId: randomUUID() });

        // Action
        const saves = await Promise.allSettled([
          scanStore.insertMany([scan, Scan.restore(existing)]),
          scanStore.insertMany([scan, scan]),
          scanStore.insertMany([scan, orphan])
        ]);

        // Assert
        expect(saves.map(failureOf)).toEqual(saves.map(() => expect.any(DatabaseError) as DatabaseError));
        expect((await scanStore.listByDataSourceId(dataSource.id)).map(({ id }) => id)).toEqual([existing.id]);
      });

      test("should save nothing when there are no scans", async () => {
        // Setup
        const { scanStore } = await setupScenario();

        // Action
        const saved = await scanStore.insertMany([]);

        // Assert
        expect(saved).toEqual([]);
      });
    });

    describe("ScanStore.transition", () => {
      test("should set only the transition's columns when the scan is in one of its statuses", async () => {
        // Setup
        const { scanStore, given } = await setupScenario();
        const scan = await given.scan({ status: SecretScanningScanStatus.Scanning, metadata: { pullRequest: 7 } });
        const now = new Date();

        // Action
        const isApplied = await scanStore.transition(scan.id, Scan.complete({}, now));

        // Assert
        expect(isApplied).toBe(true);
        expect((await scanStore.findById(scan.id))?.toJSON()).toEqual({
          ...scan,
          status: SecretScanningScanStatus.Completed,
          completedAt: now
        });
      });

      test("should change nothing when the scan is in none of the statuses or is gone", async () => {
        // Setup
        const { scanStore, given } = await setupScenario();
        const scan = await given.scan({ status: SecretScanningScanStatus.Completed });

        // Action
        const applied = [
          await scanStore.transition(scan.id, Scan.fail({ statusMessage: "late" })),
          await scanStore.transition(randomUUID(), Scan.start({ trackProgress: true }))
        ];

        // Assert
        expect(applied).toEqual([false, false]);
        expect((await scanStore.findById(scan.id))?.toJSON()).toEqual(scan);
      });

      test("should save and keep the resume point across progress", async () => {
        // Setup
        const { scanStore, given } = await setupScenario();
        const { id } = await given.scan({ status: SecretScanningScanStatus.Scanning });
        const resumePoint = { lastScannedCommit: "abc", lastScannedCommitDigest: "digest" };
        await scanStore.transition(id, Scan.recordProgress(resumePoint));

        // Action
        await scanStore.transition(id, Scan.recordProgress());

        // Assert
        expect((await scanStore.findById(id))?.resumePoint).toEqual(resumePoint);
      });
    });

    describe("ScanStore lookups", () => {
      test("should fail on an ID that is no UUID", async () => {
        // Setup
        const { scanStore, dataSource } = await setupScenario();
        const { projectId } = dataSource;
        const id = "not-a-uuid";

        // Action
        const lookups = await Promise.allSettled([
          scanStore.findById(id),
          scanStore.listByDataSourceId(id),
          scanStore.listWithDetailsByDataSourceId(id),
          scanStore.listInFlightFullScans([id]),
          scanStore.listForAlert({ projectId, dataSourceId: dataSource.id, scanIds: [id] }),
          scanStore.transition(id, Scan.recordProgress())
        ]);

        // Assert
        expect(lookups.map(failureOf)).toEqual(lookups.map(() => expect.any(DatabaseError) as DatabaseError));
      });
    });

    describe("ScanStore.listByDataSourceId", () => {
      test("should list only the scans of the data source's resources", async () => {
        // Setup
        const { scanStore, given, dataSource, resource } = await setupScenario();
        const scan = await given.scan({ resourceId: resource.id });
        await given.scan();

        // Action
        const scans = await scanStore.listByDataSourceId(dataSource.id);

        // Assert
        expect(scans.map((listed) => listed.toJSON())).toEqual([scan]);
      });
    });

    describe("ScanStore.listWithDetailsByDataSourceId", () => {
      test("should count the findings a scan saved a location of, by whether they are open", async () => {
        // Setup
        const { scanStore, given, dataSource, resource } = await setupScenario();
        const scan = await given.scan({ resourceId: resource.id });
        const open = await given.locatedFinding(scan);
        await given.location(scan, open.id);
        await given.locatedFinding(scan, { status: SecretScanningFindingStatus.Ignore });
        await given.finding(scan);

        // Action
        const scans = await scanStore.listWithDetailsByDataSourceId(dataSource.id);

        // Assert
        expect(scans).toEqual([{ ...scan, resourceName: resource.name, unresolvedFindings: 1, resolvedFindings: 1 }]);
      });
    });

    describe("ScanStore.listInFlightFullScans", () => {
      test("should list only full scans of the resources that are queued or scanning", async () => {
        // Setup
        const { scanStore, given, resource } = await setupScenario();
        const { id: resourceId } = resource;
        const queued = await given.scan({ resourceId, status: SecretScanningScanStatus.Queued });
        const scanning = await given.scan({ resourceId, status: SecretScanningScanStatus.Scanning });
        await given.scan({ resourceId, status: SecretScanningScanStatus.Completed });
        await given.scan({
          resourceId,
          status: SecretScanningScanStatus.Queued,
          type: SecretScanningScanType.Realtime
        });
        await given.scan({ status: SecretScanningScanStatus.Queued });

        // Action
        const scans = await scanStore.listInFlightFullScans([resourceId]);

        // Assert
        expect(new Set(scans.map(({ id }) => id))).toEqual(new Set([queued.id, scanning.id]));
      });
    });

    // Instance-wide reads: the cutoffs lie decades back, so other tests' scans are never in range.
    describe("ScanStore.listStuck", () => {
      const year = (value: number) => new Date(Date.UTC(value, 0, 1));

      test("should list scans without progress since the cutoff, oldest first", async () => {
        // Setup
        const { scanStore, given, dataSource, resource } = await setupScenario();
        const { id: resourceId } = resource;
        const { Scanning, Queued } = SecretScanningScanStatus;
        const { Realtime } = SecretScanningScanType;
        const newer = await given.scan({ resourceId, status: Queued, type: Realtime, createdAt: year(1982) });
        const older = await given.scan({ resourceId, status: Scanning, createdAt: year(1981) });
        await given.scan({ resourceId, status: Scanning, createdAt: year(1980), startedAt: year(1995) });
        await given.scan({ resourceId, status: Scanning, createdAt: year(1980), progressUpdatedAt: year(1995) });
        await given.scan({ resourceId, status: Queued, createdAt: year(1980) });

        // Action
        const stuck = await scanStore.listStuck({ before: year(1990), limit: 1000 });

        // Assert
        const own = stuck.filter(({ dataSourceId }) => dataSourceId === dataSource.id);
        expect(own.map(({ scan }) => scan.id)).toEqual([older.id, newer.id]);
        expect(own[0].resourceName).toBe(resource.name);
      });

      test("should return no more than the limit", async () => {
        // Setup
        const { scanStore, given, resource } = await setupScenario();
        const { id: resourceId } = resource;
        await given.scan({ resourceId, status: SecretScanningScanStatus.Scanning, createdAt: year(1981) });
        await given.scan({ resourceId, status: SecretScanningScanStatus.Scanning, createdAt: year(1981) });

        // Action
        const stuck = await scanStore.listStuck({ before: year(1990), limit: 1 });

        // Assert
        expect(stuck).toHaveLength(1);
      });
    });

    describe("ScanStore.listFullScansQueuedBefore", () => {
      test("should list only full scans still queued since the cutoff, oldest first", async () => {
        // Setup
        const { scanStore, given, dataSource, resource } = await setupScenario();
        const { id: resourceId } = resource;
        const status = SecretScanningScanStatus.Queued;
        const newer = await given.scan({ resourceId, status, createdAt: hoursAgo(5) });
        const older = await given.scan({ resourceId, status, createdAt: hoursAgo(6) });
        await given.scan({ resourceId, status, createdAt: hoursAgo(1) });
        await given.scan({ resourceId, status, createdAt: hoursAgo(5), type: SecretScanningScanType.Realtime });
        await given.scan({ resourceId, status: SecretScanningScanStatus.Scanning, createdAt: hoursAgo(5) });

        // Action
        const queued = await scanStore.listFullScansQueuedBefore({ before: hoursAgo(3), limit: 1000 });

        // Assert
        const own = queued.filter(({ dataSourceId }) => dataSourceId === dataSource.id);
        expect(own.map(({ scan }) => scan.id)).toEqual([older.id, newer.id]);
      });
    });

    describe("ScanStore.listForAlert", () => {
      test("should give the scans of the data source with where they belong", async () => {
        // Setup
        const { scanStore, given, dataSource, resource } = await setupScenario();
        const scan = await given.scan({ resourceId: resource.id });
        const elsewhere = await given.scan();

        // Action
        const scans = await scanStore.listForAlert({
          projectId: dataSource.projectId,
          dataSourceId: dataSource.id,
          scanIds: [scan.id, elsewhere.id]
        });

        // Assert
        expect(scans).toEqual([
          {
            scanId: scan.id,
            scanType: scan.type,
            scanTrigger: scan.trigger,
            resourceName: resource.name,
            dataSourceId: dataSource.id,
            dataSourceName: dataSource.name,
            dataSourceType: dataSource.type
          }
        ]);
      });

      test("should leave out other projects, and other triggers when triggers are given", async () => {
        // Setup
        const { scanStore, given, dataSource, resource, newProject } = await setupScenario();
        const { projectId: otherProjectId } = await newProject();
        const manual = await given.scan({ resourceId: resource.id, trigger: SecretScanningScanTrigger.Manual });
        const push = await given.scan({ resourceId: resource.id, trigger: SecretScanningScanTrigger.Push });
        const input = { projectId: dataSource.projectId, dataSourceId: dataSource.id, scanIds: [manual.id, push.id] };

        // Action
        const [onPush, onNothing, inOtherProject] = await Promise.all([
          scanStore.listForAlert({ ...input, scanTriggers: [SecretScanningScanTrigger.Push] }),
          scanStore.listForAlert({ ...input, scanTriggers: [] }),
          scanStore.listForAlert({ ...input, projectId: otherProjectId })
        ]);

        // Assert
        expect(onPush.map(({ scanId }) => scanId)).toEqual([push.id]);
        expect(onNothing).toEqual([]);
        expect(inOtherProject).toEqual([]);
      });
    });
  });
};
