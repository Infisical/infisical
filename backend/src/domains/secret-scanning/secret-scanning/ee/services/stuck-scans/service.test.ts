import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { logger } from "@app/lib/logger";

import type { TScanRecord } from "../../models/scan";
import { NEVER_STARTED_SCAN_STATUS_MESSAGE, STUCK_SCAN_STATUS_MESSAGE } from "../../models/scan-status-messages";
import { SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";
import {
  SecretScanningDataSource,
  SecretScanningScanStatus,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../../models/secret-scanning-enums";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import { StuckScansService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const STUCK_SCAN_TIMEOUT_MS = 60 * 60 * 1000;

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000);

const setup = async () => {
  const built = buildSecretScanning();
  const { seed, state, project } = built;
  const dataSource = await seed.dataSource({ project, externalId: "7" });
  const resource = await seed.resource({ dataSourceId: dataSource.id });
  const seedScan = (overrides: Partial<TScanRecord>) =>
    seed.scan({ resourceId: resource.id, createdAt: minutesAgo(90), ...overrides });
  const service = new StuckScansService(
    built.dataSourceStore,
    built.scanStore,
    built.scanQueue,
    built.providerClients,
    built.scanOutcome,
    built.scanAuditRecorder,
    { stuckScanTimeoutMs: STUCK_SCAN_TIMEOUT_MS }
  );
  const savedScan = ({ id }: TScanRecord) => state.scans.get(id)!;
  const auditedScanIds = () =>
    built.auditLogRecorderService.recorded
      .map(({ input }) => input.event)
      .filter(({ type }) => type === EventType.SECRET_SCANNING_DATA_SOURCE_SCAN)
      .map(({ metadata }) => (metadata as { scanId: string }).scanId);
  return {
    ...built,
    dataSource,
    resource,
    service,
    seedScan,
    savedScan,
    auditedScanIds,
    gitHub: built.providerClients[SecretScanningDataSource.GitHub]
  };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("StuckScansService.recoverStuckScans", () => {
  test("should send a full scan again when it is queued past the grace period", async () => {
    // Setup
    const { service, dataSource, resource, seedScan, savedScan, queue, eventEmitterService } = await setup();
    const lost = await seedScan({ status: SecretScanningScanStatus.Queued });
    await seedScan({ status: SecretScanningScanStatus.Queued, createdAt: minutesAgo(4) });

    // Action
    await service.recoverStuckScans();

    // Assert
    expect(queue.jobs.map(({ data }) => data)).toEqual([
      { scanId: lost.id, resourceId: resource.id, dataSourceId: dataSource.id }
    ]);
    expect(savedScan(lost)).toEqual(lost);
    expect(eventEmitterService.emitted).toEqual([]);
  });

  test("should go on when one queued scan can't be sent again", async () => {
    // Setup
    const { service, queue, seedScan, savedScan } = await setup();
    await seedScan({ status: SecretScanningScanStatus.Queued });
    const sent = await seedScan({ status: SecretScanningScanStatus.Queued, createdAt: minutesAgo(80) });
    const stuck = await seedScan({ status: SecretScanningScanStatus.Scanning });
    vi.spyOn(queue, "queue").mockRejectedValueOnce(new Error("Redis is down"));

    // Action
    await service.recoverStuckScans();

    // Assert
    expect(queue.jobs.map(({ data }) => data)).toEqual([expect.objectContaining({ scanId: sent.id })]);
    expect(savedScan(stuck).status).toBe(SecretScanningScanStatus.Failed);
  });

  test.each([
    {
      given: "scan with no progress for the timeout",
      overrides: { status: SecretScanningScanStatus.Scanning, progressUpdatedAt: minutesAgo(61) },
      expected: { status: SecretScanningScanStatus.Failed, statusMessage: STUCK_SCAN_STATUS_MESSAGE }
    },
    {
      given: "realtime scan that never started",
      overrides: { status: SecretScanningScanStatus.Queued, type: SecretScanningScanType.Realtime },
      expected: { status: SecretScanningScanStatus.Failed, statusMessage: NEVER_STARTED_SCAN_STATUS_MESSAGE }
    },
    {
      given: "long scan still making progress",
      overrides: { status: SecretScanningScanStatus.Scanning, progressUpdatedAt: minutesAgo(59) },
      expected: { status: SecretScanningScanStatus.Scanning, statusMessage: null }
    }
  ])("should leave a $given as $expected.status", async ({ overrides, expected }) => {
    // Setup
    const { service, seedScan, savedScan } = await setup();
    const scan = await seedScan(overrides);

    // Action
    await service.recoverStuckScans();

    // Assert
    expect(savedScan(scan)).toMatchObject(expected);
  });

  test("should alert, audit and time out the report of a stuck pull request scan", async () => {
    // Setup
    const { service, gitHub, eventEmitterService, seedScan, auditedScanIds } = await setup();
    const scan = await seedScan({
      status: SecretScanningScanStatus.Scanning,
      type: SecretScanningScanType.Realtime,
      trigger: SecretScanningScanTrigger.PullRequest,
      metadata: { pullRequestNumber: 3, baseSha: "base", headSha: "head", checkRunId: 9 }
    });

    // Action
    await service.recoverStuckScans();

    // Assert
    expect(gitHub.callsTo("report.fail")).toEqual([{ reason: STUCK_SCAN_STATUS_MESSAGE, isTimedOut: true }]);
    expect(auditedScanIds()).toEqual([scan.id]);
    expect(eventEmitterService.emitted).toEqual([
      expect.objectContaining({
        type: SecretScanningAlertEvent.ScanFailed,
        data: expect.objectContaining({
          targetIds: [scan.id],
          errorMessage: STUCK_SCAN_STATUS_MESSAGE
        }) as unknown
      })
    ]);
  });

  test("should keep the outcome of a scan its worker closes after it was listed", async () => {
    // Setup
    const { service, state, scanStore, gitHub, eventEmitterService, seedScan, savedScan, auditedScanIds } =
      await setup();
    const scan = await seedScan({ status: SecretScanningScanStatus.Scanning });
    const listStuck = scanStore.listStuck.bind(scanStore);
    vi.spyOn(scanStore, "listStuck").mockImplementationOnce(async (input) => {
      const stuckScans = await listStuck(input);
      state.scans.set(scan.id, { ...scan, status: SecretScanningScanStatus.Completed });
      return stuckScans;
    });

    // Action
    await service.recoverStuckScans();

    // Assert
    expect(savedScan(scan).status).toBe(SecretScanningScanStatus.Completed);
    expect(gitHub.calls).toEqual([]);
    expect(eventEmitterService.emitted).toEqual([]);
    expect(auditedScanIds()).toEqual([]);
  });

  test("should leave a queued realtime scan its worker starts after it was listed", async () => {
    // Setup
    const { service, state, scanStore, eventEmitterService, seedScan, savedScan } = await setup();
    const scan = await seedScan({ status: SecretScanningScanStatus.Queued, type: SecretScanningScanType.Realtime });
    const started = { ...scan, status: SecretScanningScanStatus.Scanning };
    const listStuck = scanStore.listStuck.bind(scanStore);
    vi.spyOn(scanStore, "listStuck").mockImplementationOnce(async (input) => {
      const stuckScans = await listStuck(input);
      state.scans.set(scan.id, started);
      return stuckScans;
    });

    // Action
    await service.recoverStuckScans();

    // Assert
    expect(savedScan(scan)).toEqual(started);
    expect(eventEmitterService.emitted).toEqual([]);
  });

  test("should go on when one stuck scan can't be failed", async () => {
    // Setup
    const { service, scanOutcome, seedScan, savedScan } = await setup();
    const first = await seedScan({ status: SecretScanningScanStatus.Scanning });
    const second = await seedScan({ status: SecretScanningScanStatus.Scanning, createdAt: minutesAgo(80) });
    vi.spyOn(scanOutcome, "failScan").mockRejectedValueOnce(new Error("database is gone"));

    // Action
    await service.recoverStuckScans();

    // Assert
    expect(savedScan(first).status).toBe(SecretScanningScanStatus.Scanning);
    expect(savedScan(second).status).toBe(SecretScanningScanStatus.Failed);
    expect(vi.mocked(logger.error)).toHaveBeenCalledTimes(1);
  });

  test("should fail the scan without an alert or an audit log when a replica doesn't have its data source", async () => {
    // Setup
    const { service, dataSource, dataSourceStore, eventEmitterService, seedScan, savedScan, auditedScanIds } =
      await setup();
    const scan = await seedScan({ status: SecretScanningScanStatus.Scanning });
    const findById = vi.spyOn(dataSourceStore, "findById").mockResolvedValueOnce(null);

    // Action
    await service.recoverStuckScans();

    // Assert
    expect(findById.mock.calls).toEqual([[dataSource.id]]);
    expect(savedScan(scan).status).toBe(SecretScanningScanStatus.Failed);
    expect(eventEmitterService.emitted).toEqual([]);
    expect(auditedScanIds()).toEqual([]);
  });
});
