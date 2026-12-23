import { QueueJobs, QueueName } from "@app/queue/queue-service";

import { executeHostScan } from "./pki-discovery-host-scan-fns";
import { pkiDiscoveryQueueFactory } from "./pki-discovery-queue";
import { executeScan } from "./pki-discovery-scan-fns";
import { PkiDiscoveryScanStatus, PkiDiscoveryType } from "./pki-discovery-types";

vi.mock("./pki-discovery-scan-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  executeScan: vi.fn()
}));
vi.mock("./pki-discovery-host-scan-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  executeHostScan: vi.fn()
}));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

describe("scheduled discovery pass", () => {
  const PRIMARY = "primary";
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);

  // Reads that miss the primary get what a replica that is far behind would return: nothing.
  const queuedBy = async (
    dueJobs: { id: string; lastScanStatus: string | null; lastScanQueuedAt?: Date; updatedAt: Date }[]
  ) => {
    const start = vi.fn<(name: QueueName, handler: (job: { name: QueueJobs }) => Promise<void>) => void>();
    const queue = vi.fn<(name: QueueName, job: QueueJobs, data: { discoveryId: string }) => Promise<void>>();
    pkiDiscoveryQueueFactory({
      pkiDiscoveryConfigDAL: {
        primaryNode: vi.fn(() => PRIMARY),
        findDueForScan: vi.fn(async (tx?: unknown) => (tx === PRIMARY ? dueJobs : []))
      },
      queueService: { start, queue },
      cronJob: { register: vi.fn() }
    } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]).startPkiDiscoveryScanQueue();
    const [, handler] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryScan) ?? [];
    await handler?.({ name: QueueJobs.PkiDiscoveryScheduledScan });
    return queue.mock.calls.map(([, , { discoveryId }]) => discoveryId);
  };

  test("queues every due job whose last scan finished, however recently", async () => {
    const queued = await queuedBy([
      { id: "never-scanned", lastScanStatus: null, updatedAt: hoursAgo(1) },
      { id: "completed", lastScanStatus: PkiDiscoveryScanStatus.Completed, updatedAt: hoursAgo(1) },
      { id: "failed", lastScanStatus: PkiDiscoveryScanStatus.Failed, updatedAt: hoursAgo(1) },
      { id: "cancelled", lastScanStatus: PkiDiscoveryScanStatus.Cancelled, updatedAt: hoursAgo(1) }
    ]);

    expect(queued).toEqual(["never-scanned", "completed", "failed", "cancelled"]);
  });

  test("leaves alone a due job whose scan can still be waiting or running", async () => {
    const queued = await queuedBy([
      { id: "pending", lastScanStatus: PkiDiscoveryScanStatus.Pending, updatedAt: hoursAgo(1) },
      { id: "running", lastScanStatus: PkiDiscoveryScanStatus.Running, updatedAt: hoursAgo(1) },
      { id: "largest-acm-job", lastScanStatus: PkiDiscoveryScanStatus.Running, updatedAt: hoursAgo(19) }
    ]);

    expect(queued).toEqual([]);
  });

  test("queues a due job whose scan was lost, so it doesn't stay stuck for good", async () => {
    const queued = await queuedBy([
      { id: "pending", lastScanStatus: PkiDiscoveryScanStatus.Pending, updatedAt: hoursAgo(48) },
      { id: "running", lastScanStatus: PkiDiscoveryScanStatus.Running, updatedAt: hoursAgo(48) },
      { id: "lost-by-the-pass-before", lastScanStatus: PkiDiscoveryScanStatus.Running, updatedAt: hoursAgo(23.5) },
      {
        id: "written-since",
        lastScanStatus: PkiDiscoveryScanStatus.Running,
        lastScanQueuedAt: hoursAgo(21),
        updatedAt: hoursAgo(1)
      }
    ]);

    expect(queued).toEqual(["pending", "running", "lost-by-the-pass-before", "written-since"]);
  });
});

describe("a queued scan", () => {
  const PRIMARY = "primary";
  // The replica has not caught up with anything written since the claim.
  const worker = (onPrimary: Record<string, unknown> | undefined) => {
    const recordScanOutcome = vi.fn();
    const start =
      vi.fn<(name: QueueName, handler: (job: { name: QueueJobs; data?: unknown }) => Promise<void>) => void>();
    pkiDiscoveryQueueFactory({
      pkiDiscoveryConfigDAL: {
        findById: vi.fn(async (_id: string, tx?: unknown) => (tx === PRIMARY ? onPrimary : undefined)),
        primaryNode: vi.fn(() => PRIMARY),
        transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
        findByIdForUpdate: vi.fn(async () => onPrimary),
        recordScanOutcome
      },
      pkiDiscoveryScanHistoryDAL: { findById: vi.fn(async () => undefined), updateById: vi.fn() },
      queueService: { start, queue: vi.fn() },
      cronJob: { register: vi.fn() }
    } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]).startPkiDiscoveryScanQueue();
    const [, handler] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryScan) ?? [];
    const run = () => handler?.({ name: QueueJobs.PkiDiscoveryRunScan, data: { discoveryId: "job-1" } });
    return { run, recordScanOutcome };
  };

  beforeEach(() => {
    vi.mocked(executeScan).mockClear();
    vi.mocked(executeHostScan).mockClear();
  });

  test("runs for a job the primary holds before the replica has it", async () => {
    const { run } = worker({ id: "job-1", discoveryType: PkiDiscoveryType.AwsAcm });

    await run();

    expect(executeHostScan).toHaveBeenCalledTimes(1);
  });

  test("does nothing for a job deleted after the claim", async () => {
    const { run, recordScanOutcome } = worker(undefined);

    await run();

    expect(executeScan).not.toHaveBeenCalled();
    expect(executeHostScan).not.toHaveBeenCalled();
    expect(recordScanOutcome).not.toHaveBeenCalled();
  });

  test("marks a job of a type this release can't scan as failed, so it isn't left pending", async () => {
    const { run, recordScanOutcome } = worker({ id: "job-1", discoveryType: "a-newer-type" });

    await expect(run()).rejects.toThrow("Unsupported discovery type: a-newer-type");

    expect(recordScanOutcome).toHaveBeenCalledWith(
      "job-1",
      { claimedAt: undefined },
      expect.objectContaining({ lastScanStatus: PkiDiscoveryScanStatus.Failed }),
      "tx"
    );
  });
});

describe("the rescans of an installation", () => {
  const INSTALLATION = "8d3b0b0e-6a1f-4f4e-9c55-2f1f7a0b6c10";
  const queueWith = (jobIds: string[], findById = vi.fn()) => {
    const start =
      vi.fn<(name: QueueName, handler: (job: { name: QueueJobs; data?: unknown }) => Promise<void>) => void>();
    const factory = pkiDiscoveryQueueFactory({
      pkiCertificateInstallationDAL: { findById, primaryNode: () => "primary" },
      queueService: {
        start,
        queue: async (_name: QueueName, _job: QueueJobs, _data: unknown, { jobId }: { jobId: string }) => {
          jobIds.push(jobId);
        },
        getUnfinishedJobIds: async (name: QueueName) => (name === QueueName.PkiDiscoveryRescan ? jobIds : [])
      },
      cronJob: { register: vi.fn() }
    } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]);
    factory.startPkiDiscoveryScanQueue();
    const [, work] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryRescan) ?? [];
    return { factory, work };
  };

  test("are found by the installation's ID, until the last of them has left the queue", async () => {
    const jobIds: string[] = [];
    const { factory } = queueWith(jobIds);
    expect(await factory.hasQueuedRescan(INSTALLATION)).toBe(false);

    await factory.queueInstallationRescan("another-installation");
    expect(await factory.hasQueuedRescan(INSTALLATION)).toBe(false);

    jobIds.push(`pki-installation-rescan-${INSTALLATION}-1`);
    await factory.queueInstallationRescan(INSTALLATION);
    expect(await factory.hasQueuedRescan(INSTALLATION)).toBe(true);
    jobIds.splice(jobIds.indexOf(`pki-installation-rescan-${INSTALLATION}-1`), 1);
    expect(await factory.hasQueuedRescan(INSTALLATION)).toBe(true);
    jobIds.length = 0;
    expect(await factory.hasQueuedRescan(INSTALLATION)).toBe(false);
  });

  test("recognizes a rescan the previous release queued", async () => {
    const { factory } = queueWith([`pki-installation-rescan-${INSTALLATION}-1766397600000`]);

    expect(await factory.hasQueuedRescan(INSTALLATION)).toBe(true);
  });

  test("leave the queue only after they end, so what they wrote can be read", async () => {
    let end: (row?: unknown) => void = () => {};
    const { work } = queueWith(
      [],
      vi.fn(
        () =>
          new Promise((resolve) => {
            end = resolve;
          })
      )
    );
    let hasLeft = false;
    const job = work?.({ name: QueueJobs.PkiDiscoveryRescanInstallation, data: { installationId: INSTALLATION } }).then(
      () => {
        hasLeft = true;
      }
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    expect(hasLeft).toBe(false);

    end();
    await job;
    expect(hasLeft).toBe(true);
  });
});
