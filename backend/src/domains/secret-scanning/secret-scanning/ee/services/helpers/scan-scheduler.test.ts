import { randomUUID } from "node:crypto";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { DataSource, type TDataSourceRecord } from "../../models/data-source";
import { initialPullRequestScanMetadata } from "../../models/providers/github/pull-request-check";
import { Scan } from "../../models/scan";
import {
  SecretScanningDataSource,
  SecretScanningScanStatus,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../../models/secret-scanning-enums";
import type { TRealtimeScanPayload } from "../../models/secret-scanning-types";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import type { TSecretScanningStores } from "../dependencies";
import { SecretScanningQueues } from "./scan-queue";
import { ScanScheduler } from "./scan-scheduler";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const setup = async (overrides: Partial<TDataSourceRecord> = {}) => {
  const bench = buildSecretScanning();
  const { seed, state, queue, project } = bench;
  const record = await seed.dataSource({ project, type: SecretScanningDataSource.GitHub, ...overrides });
  const addResource = (externalId: string, name = `acme/${externalId}`) =>
    seed.resource({ dataSourceId: record.id, externalId, name });

  const buildScheduler = ({
    enqueueFailure,
    change,
    commitFailure
  }: {
    // Fails the submissions this is true for.
    enqueueFailure?: (attempt: number) => boolean;
    change?: (stores: TSecretScanningStores) => void;
    commitFailure?: Error;
  } = {}) => {
    let attempt = 0;
    const enqueue =
      <T>(submit: (job: T) => Promise<void>) =>
      async (job: T) => {
        attempt += 1;
        if (enqueueFailure?.(attempt)) throw new Error("redis is down");
        await submit(job);
      };

    return new ScanScheduler(
      {
        run: (work) =>
          bench.transactionRunner.run(async (context) => {
            change?.(context.stores);
            const result = await work(context);
            if (commitFailure) throw commitFailure;
            return result;
          }),
        within: (tx) => bench.transactionRunner.within(tx)
      },
      bench.resourceStore,
      bench.scanStore,
      {
        enqueueFullScan: enqueue((job) => bench.scanQueue.enqueueFullScan(job)),
        enqueueRealtimeScan: enqueue((job) => bench.scanQueue.enqueueRealtimeScan(job))
      },
      bench.scanOutcome,
      bench.providerClients
    );
  };

  return {
    ...bench,
    dataSource: DataSource.restore(record),
    addResource,
    buildScheduler,
    scheduler: buildScheduler(),
    savedScans: () => [...state.scans.values()],
    savedResources: () => [...state.resources.values()],
    jobs: () => queue.jobs.map(({ queue: name, data }) => ({ name, data }))
  };
};

const pushOf = (id: number, fullName: string) =>
  ({ repository: { id, full_name: fullName } }) as unknown as TRealtimeScanPayload;

const failSaving = (stores: TSecretScanningStores) => {
  // eslint-disable-next-line no-param-reassign
  stores.scanStore.insertMany = async () => {
    throw new Error("insert failed");
  };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ScanScheduler.scheduleFullScans", () => {
  test("should refuse a data source with no resources without asking the provider", async () => {
    // Setup
    const { scheduler, dataSource, savedScans, jobs, providerClients } = await setup();

    // Action
    const result = scheduler.scheduleFullScans({
      dataSourceId: dataSource.id,
      trigger: SecretScanningScanTrigger.Manual
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "This data source has no resources to scan. Add one, then try again." })
    );
    expect(savedScans()).toEqual([]);
    expect(jobs()).toEqual([]);
    expect(providerClients[SecretScanningDataSource.GitHub].calls).toEqual([]);
  });

  test("should queue the data source's own resources, leaving out one with a full scan in flight", async () => {
    // Setup
    const { scheduler, dataSource, addResource, seed, savedScans, jobs, providerClients } = await setup();
    const idle = await addResource("1");
    const scanning = await addResource("2");
    const waiting = await addResource("3");
    const inFlight = [
      await seed.scan({ resourceId: scanning.id, status: SecretScanningScanStatus.Scanning }),
      await seed.scan({ resourceId: waiting.id, status: SecretScanningScanStatus.Queued })
    ].map(({ id }) => id);
    const userId = randomUUID();

    // Action
    await scheduler.scheduleFullScans({
      dataSourceId: dataSource.id,
      trigger: SecretScanningScanTrigger.Manual,
      triggeredByUserId: userId
    });

    // Assert
    const added = savedScans().filter(({ id }) => !inFlight.includes(id));
    expect(added).toEqual([
      expect.objectContaining({
        resourceId: idle.id,
        type: SecretScanningScanType.Historical,
        status: SecretScanningScanStatus.Queued,
        trigger: SecretScanningScanTrigger.Manual,
        triggeredByUserId: userId
      })
    ]);
    expect(jobs()).toEqual([
      {
        name: SecretScanningQueues.fullScan,
        data: { scanId: added[0].id, resourceId: idle.id, dataSourceId: dataSource.id }
      }
    ]);
    expect(providerClients[SecretScanningDataSource.GitHub].calls).toEqual([]);
  });

  test("should queue a resource whose only scan in flight is a realtime one", async () => {
    // Setup
    const { scheduler, dataSource, addResource, seed, jobs } = await setup();
    const { id: resourceId } = await addResource("1");
    await seed.scan({
      resourceId,
      type: SecretScanningScanType.Realtime,
      status: SecretScanningScanStatus.Scanning
    });

    // Action
    await scheduler.scheduleFullScans({ dataSourceId: dataSource.id, trigger: SecretScanningScanTrigger.Manual });

    // Assert
    expect(jobs()).toHaveLength(1);
  });

  test("should scan nothing when every resource already has a full scan in flight", async () => {
    // Setup
    const { scheduler, dataSource, addResource, seed, savedScans, jobs } = await setup();
    const { id: resourceId } = await addResource("1");
    await seed.scan({ resourceId, status: SecretScanningScanStatus.Queued });

    // Action
    await scheduler.scheduleFullScans({ dataSourceId: dataSource.id, trigger: SecretScanningScanTrigger.Manual });

    // Assert
    expect(savedScans()).toHaveLength(1);
    expect(jobs()).toEqual([]);
  });

  test("should scan only the resource asked for, and refuse once it is gone", async () => {
    // Setup
    const { scheduler, dataSource, addResource, savedScans } = await setup();
    await addResource("1");
    const { id: resourceId } = await addResource("2");
    const scan = (resourceExternalId: string) =>
      scheduler.scheduleFullScans({
        dataSourceId: dataSource.id,
        trigger: SecretScanningScanTrigger.Manual,
        resourceExternalId
      });

    // Action
    await scan("2");
    const missing = scan("3");

    // Assert
    await expect(missing).rejects.toThrow(
      new RuleViolationError({ message: "This resource is no longer in the data source." })
    );
    expect(savedScans().map((saved) => saved.resourceId)).toEqual([resourceId]);
  });

  test("should scan only the resources just added", async () => {
    // Setup
    const { scheduler, dataSource, addResource, savedScans } = await setup();
    await addResource("1");
    const added = await addResource("2");

    // Action
    await scheduler.scheduleFullScans({
      dataSourceId: dataSource.id,
      trigger: SecretScanningScanTrigger.ResourcesAdded,
      addedExternalIds: ["2"]
    });

    // Assert
    expect(savedScans()).toEqual([
      expect.objectContaining({ resourceId: added.id, trigger: SecretScanningScanTrigger.ResourcesAdded })
    ]);
  });

  test("should keep a scan whose job couldn't be submitted, log it, and submit the rest", async () => {
    // Setup
    const { buildScheduler, dataSource, addResource, savedScans, jobs } = await setup();
    await addResource("1");
    await addResource("2");

    // Action
    await buildScheduler({ enqueueFailure: (attempt) => attempt === 1 }).scheduleFullScans({
      dataSourceId: dataSource.id,
      trigger: SecretScanningScanTrigger.Manual
    });

    // Assert
    const [lost, submitted] = savedScans();
    expect([lost.status, submitted.status]).toEqual([SecretScanningScanStatus.Queued, SecretScanningScanStatus.Queued]);
    expect(jobs().map(({ data }) => (data as { scanId: string }).scanId)).toEqual([submitted.id]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      `secretScanningV2Queue: Failed to submit full scan, leaving it for redelivery [scanId=${lost.id}] [resourceId=${lost.resourceId}] [dataSourceId=${dataSource.id}]`
    );
  });

  test("should submit no job and report the reason when the scans can't be saved", async () => {
    // Setup
    const { buildScheduler, dataSource, addResource, savedScans, jobs } = await setup();
    await addResource("1");

    // Action
    const result = buildScheduler({ change: failSaving }).scheduleFullScans({
      dataSourceId: dataSource.id,
      trigger: SecretScanningScanTrigger.Manual
    });

    // Assert
    await expect(result).rejects.toThrow(new ExternalSystemError({ message: "Failed to queue scan: insert failed" }));
    expect(savedScans()).toEqual([]);
    expect(jobs()).toEqual([]);
  });

  test("should submit jobs only after the scans are committed", async () => {
    // Setup
    const { buildScheduler, dataSource, addResource, savedScans, jobs } = await setup();
    await addResource("1");

    // Action
    const result = buildScheduler({ commitFailure: new Error("commit failed") }).scheduleFullScans({
      dataSourceId: dataSource.id,
      trigger: SecretScanningScanTrigger.Manual
    });

    // Assert
    await expect(result).rejects.toThrow("Failed to queue scan: commit failed");
    expect(savedScans()).toEqual([]);
    expect(jobs()).toEqual([]);
  });
});

describe("ScanScheduler.addDiscoveredResource", () => {
  const discovered = { externalId: "7", name: "acme/new" };

  test("should add the resource and scan its history", async () => {
    // Setup
    const { scheduler, dataSource, savedResources, savedScans, jobs } = await setup();

    // Action
    const resource = await scheduler.addDiscoveredResource({
      dataSource,
      resource: discovered,
      trigger: SecretScanningScanTrigger.PullRequest
    });

    // Assert
    expect(resource).toMatchObject({ ...discovered, dataSourceId: dataSource.id });
    expect(savedResources()).toEqual([expect.objectContaining({ id: resource?.id, ...discovered })]);
    expect(savedScans()).toEqual([
      expect.objectContaining({
        resourceId: resource?.id,
        type: SecretScanningScanType.Historical,
        trigger: SecretScanningScanTrigger.PullRequest
      })
    ]);
    expect(jobs()).toEqual([
      {
        name: SecretScanningQueues.fullScan,
        data: { scanId: savedScans()[0].id, resourceId: resource?.id, dataSourceId: dataSource.id }
      }
    ]);
  });

  test("should only add the resource when new resources' history isn't scanned", async () => {
    // Setup
    const { scheduler, dataSource, savedResources, savedScans, jobs } = await setup({ isHistoricalScanEnabled: false });

    // Action
    const resource = await scheduler.addDiscoveredResource({
      dataSource,
      resource: discovered,
      trigger: SecretScanningScanTrigger.Push
    });

    // Assert
    expect(savedResources()).toEqual([expect.objectContaining({ id: resource?.id, ...discovered })]);
    expect(savedScans()).toEqual([]);
    expect(jobs()).toEqual([]);
  });

  test("should still return the resource, and keep its scan, when the job can't be submitted", async () => {
    // Setup
    const { buildScheduler, dataSource, savedScans, jobs } = await setup();

    // Action
    const resource = await buildScheduler({ enqueueFailure: () => true }).addDiscoveredResource({
      dataSource,
      resource: discovered,
      trigger: SecretScanningScanTrigger.Push
    });

    // Assert
    expect(resource).toMatchObject(discovered);
    expect(savedScans()).toEqual([expect.objectContaining({ status: SecretScanningScanStatus.Queued })]);
    expect(jobs()).toEqual([]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      `secretScanningV2Queue: Failed to submit full scan for discovered resource, leaving it for redelivery [scanId=${savedScans()[0].id}] [dataSourceId=${dataSource.id}] [resourceExternalId=7]`
    );
  });

  test.each([
    { step: "the scan can't be saved", failure: { change: failSaving } },
    { step: "the commit fails", failure: { commitFailure: new Error("commit failed") } }
  ])("should add nothing, submit nothing and return undefined when $step", async ({ failure }) => {
    // Setup
    const { buildScheduler, dataSource, savedResources, jobs } = await setup();

    // Action
    const resource = await buildScheduler(failure).addDiscoveredResource({
      dataSource,
      resource: discovered,
      trigger: SecretScanningScanTrigger.Push
    });

    // Assert
    expect(resource).toBeUndefined();
    expect(savedResources()).toEqual([]);
    expect(jobs()).toEqual([]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      `secretScanningV2Queue: Failed to queue full scan for discovered resource [dataSourceId=${dataSource.id}] [resourceExternalId=7]`
    );
  });
});

describe("ScanScheduler.schedulePushScan", () => {
  test("should scan the push of a known resource and take its new name", async () => {
    // Setup
    const { scheduler, dataSource, addResource, savedResources, savedScans, jobs } = await setup();
    const { id: resourceId } = await addResource("12", "acme/old");
    const payload = pushOf(12, "acme/renamed");

    // Action
    await scheduler.schedulePushScan({ dataSource, payload, isDiscovered: false });

    // Assert
    expect(savedResources()).toEqual([expect.objectContaining({ id: resourceId, name: "acme/renamed" })]);
    expect(savedScans()).toEqual([
      expect.objectContaining({
        resourceId,
        type: SecretScanningScanType.Realtime,
        trigger: SecretScanningScanTrigger.Push,
        status: SecretScanningScanStatus.Queued
      })
    ]);
    expect(jobs()).toEqual([
      {
        name: SecretScanningQueues.realtimeScan,
        data: {
          payload,
          dataSourceId: dataSource.id,
          dataSourceType: SecretScanningDataSource.GitHub,
          scanId: savedScans()[0].id,
          resourceId
        }
      }
    ]);
  });

  test("should ignore the push of a resource that was removed", async () => {
    // Setup
    const { scheduler, dataSource, savedResources, savedScans, jobs } = await setup();

    // Action
    await scheduler.schedulePushScan({ dataSource, payload: pushOf(12, "acme/gone"), isDiscovered: false });

    // Assert
    expect(savedResources()).toEqual([]);
    expect(savedScans()).toEqual([]);
    expect(jobs()).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(
      `secretScanningV2Queue: skipping diff scan, resource was removed [dataSourceId=${dataSource.id}] [resourceExternalId=12]`
    );
  });

  test("should add a discovered resource", async () => {
    // Setup
    const { scheduler, dataSource, savedResources, jobs } = await setup();

    // Action
    await scheduler.schedulePushScan({ dataSource, payload: pushOf(12, "acme/new"), isDiscovered: true });

    // Assert
    expect(savedResources()).toEqual([expect.objectContaining({ externalId: "12", name: "acme/new" })]);
    expect(jobs()).toHaveLength(1);
  });

  test("should submit no job when the commit fails", async () => {
    // Setup
    const { buildScheduler, dataSource, savedResources, savedScans, jobs } = await setup();

    // Action
    await buildScheduler({ commitFailure: new Error("commit failed") }).schedulePushScan({
      dataSource,
      payload: pushOf(12, "acme/new"),
      isDiscovered: true
    });

    // Assert
    expect(savedResources()).toEqual([]);
    expect(savedScans()).toEqual([]);
    expect(jobs()).toEqual([]);
  });

  test("should still scan the push when the new name can't be saved because no row matched", async () => {
    // Setup
    const { buildScheduler, dataSource, addResource, savedScans, jobs } = await setup();
    const { id: resourceId } = await addResource("12", "acme/old");
    const scheduler = buildScheduler({
      change: ({ resourceStore }) => {
        // eslint-disable-next-line no-param-reassign
        resourceStore.saveName = async () => null;
      }
    });

    // Action
    await scheduler.schedulePushScan({ dataSource, payload: pushOf(12, "acme/renamed"), isDiscovered: false });

    // Assert
    expect(savedScans()).toEqual([expect.objectContaining({ resourceId })]);
    expect(jobs()).toHaveLength(1);
  });

  test("should only log a job that couldn't be submitted, leaving the scan queued", async () => {
    // Setup
    const { buildScheduler, dataSource, addResource, savedScans } = await setup();
    await addResource("12");

    // Action
    await buildScheduler({ enqueueFailure: () => true }).schedulePushScan({
      dataSource,
      payload: pushOf(12, "acme/12"),
      isDiscovered: false
    });

    // Assert
    expect(savedScans()).toEqual([expect.objectContaining({ status: SecretScanningScanStatus.Queued })]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      `secretScanningV2Queue: Failed to queue diff scan [dataSourceId=${dataSource.id}] [resourceExternalId=12]`
    );
  });
});

describe("ScanScheduler.scheduleReportedScan", () => {
  const pullRequest = {
    installationId: "1",
    repository: { id: 12, full_name: "acme/12" },
    pullRequest: { number: 7, baseSha: "base", headSha: "head" },
    checkRunId: 99
  };

  const setupReported = async () => {
    const built = await setup();
    const { id: resourceId } = await built.addResource("12");
    const scan = Scan.createReported({
      id: randomUUID(),
      resourceId,
      trigger: SecretScanningScanTrigger.PullRequest,
      metadata: initialPullRequestScanMetadata(pullRequest)
    });
    return {
      ...built,
      scan,
      input: { dataSource: built.dataSource, scan, payload: pullRequest },
      reportFailures: () => built.providerClients[SecretScanningDataSource.GitHub].callsTo("report.fail")
    };
  };

  test("should save the scan with the ID its report carries and submit it", async () => {
    // Setup
    const { scheduler, scan, input, savedScans, jobs, reportFailures } = await setupReported();

    // Action
    await scheduler.scheduleReportedScan(input);

    // Assert
    expect(savedScans()).toEqual([
      expect.objectContaining({ id: scan.id, metadata: scan.metadata, status: SecretScanningScanStatus.Queued })
    ]);
    expect(jobs()).toEqual([
      { name: SecretScanningQueues.realtimeScan, data: expect.objectContaining({ scanId: scan.id }) as unknown }
    ]);
    expect(reportFailures()).toEqual([]);
  });

  test("should fail the scan without an alert and close its report when the job can't be submitted", async () => {
    // Setup
    const { buildScheduler, scan, input, savedScans, reportFailures, eventEmitterService } = await setupReported();

    // Action
    await buildScheduler({ enqueueFailure: () => true }).scheduleReportedScan(input);

    // Assert
    expect(savedScans()).toEqual([
      expect.objectContaining({
        id: scan.id,
        status: SecretScanningScanStatus.Failed,
        statusMessage: "The scan could not be started."
      })
    ]);
    expect(reportFailures()).toEqual([{ reason: "The scan could not be started." }]);
    expect(eventEmitterService.emitted).toEqual([]);
  });

  test("should close the report when the scan itself can't be saved", async () => {
    // Setup
    const { scheduler, input, savedScans, jobs, reportFailures, scanStore, eventEmitterService } =
      await setupReported();
    vi.spyOn(scanStore, "insertMany").mockRejectedValue(new Error("insert failed"));

    // Action
    await scheduler.scheduleReportedScan(input);

    // Assert
    expect(savedScans()).toEqual([]);
    expect(jobs()).toEqual([]);
    expect(eventEmitterService.emitted).toEqual([]);
    expect(reportFailures()).toEqual([{ reason: "The scan could not be started." }]);
  });

  test("should close the report even when the scan can't be marked as failed", async () => {
    // Setup
    const { transactionRunner, ...bench } = await setupReported();
    const scheduler = new ScanScheduler(
      transactionRunner,
      bench.resourceStore,
      bench.scanStore,
      {
        enqueueFullScan: async () => undefined,
        enqueueRealtimeScan: async () => {
          throw new Error("redis is down");
        }
      },
      {
        failScan: async () => {
          throw new Error("database is down");
        }
      },
      bench.providerClients
    );

    // Action
    await scheduler.scheduleReportedScan(bench.input);

    // Assert
    expect(bench.reportFailures()).toEqual([{ reason: "The scan could not be started." }]);
  });
});
