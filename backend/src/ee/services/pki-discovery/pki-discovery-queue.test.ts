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

  type TDueJob = { id: string; lastScanStatus: string | null; lastScanJobId?: string | null; updatedAt: Date };

  // Reads that miss the primary get what a replica that is far behind would return: nothing.
  const queuedBy = async (dueJobs: TDueJob[], runs: { id: string; startedAt: Date }[] = []) => {
    const start = vi.fn<(name: QueueName, handler: (job: { name: QueueJobs }) => Promise<void>) => void>();
    const queue = vi.fn<(name: QueueName, job: QueueJobs, data: { discoveryId: string }) => Promise<void>>();
    pkiDiscoveryQueueFactory({
      pkiDiscoveryConfigDAL: {
        primaryNode: vi.fn(() => PRIMARY),
        findDueForScan: vi.fn(async (tx?: unknown) => (tx === PRIMARY ? dueJobs : []))
      },
      pkiDiscoveryScanHistoryDAL: {
        find: vi.fn(async ({ $in }: { $in: { id: string[] } }, { tx }: { tx?: unknown } = {}) =>
          tx === PRIMARY ? runs.filter(({ id }) => $in.id.includes(id)) : []
        )
      },
      queueService: { start, queue },
      cronJob: { register: vi.fn() }
    } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]).startPkiDiscoveryScanQueue();
    const [, handler] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryScan) ?? [];
    await handler?.({ name: QueueJobs.PkiDiscoveryScheduledScan });
    return queue.mock.calls.map(([, , { discoveryId }]) => discoveryId);
  };

  test("queues every due job whose last scan finished, however recently", async () => {
    const queued = await queuedBy(
      [
        { id: "never-scanned", lastScanStatus: null, updatedAt: hoursAgo(1) },
        { id: "completed", lastScanStatus: PkiDiscoveryScanStatus.Completed, updatedAt: hoursAgo(1) },
        {
          id: "failed",
          lastScanStatus: PkiDiscoveryScanStatus.Failed,
          lastScanJobId: "failed-run",
          updatedAt: hoursAgo(1)
        },
        { id: "cancelled", lastScanStatus: PkiDiscoveryScanStatus.Cancelled, updatedAt: hoursAgo(1) }
      ],
      [{ id: "failed-run", startedAt: hoursAgo(1) }]
    );

    expect(queued).toEqual(["never-scanned", "completed", "failed", "cancelled"]);
  });

  test("leaves alone a due job whose scan can still be waiting or running", async () => {
    const queued = await queuedBy(
      [
        // Until its scan starts, a claimed job still names the run before it.
        {
          id: "pending",
          lastScanStatus: PkiDiscoveryScanStatus.Pending,
          lastScanJobId: "previous-run",
          updatedAt: hoursAgo(1)
        },
        {
          id: "running",
          lastScanStatus: PkiDiscoveryScanStatus.Running,
          lastScanJobId: "recent-run",
          updatedAt: hoursAgo(1)
        },
        {
          id: "largest-acm-job",
          lastScanStatus: PkiDiscoveryScanStatus.Running,
          lastScanJobId: "long-run",
          updatedAt: hoursAgo(19)
        }
      ],
      [
        { id: "previous-run", startedAt: hoursAgo(24 * 30) },
        { id: "recent-run", startedAt: hoursAgo(1) },
        { id: "long-run", startedAt: hoursAgo(19) }
      ]
    );

    expect(queued).toEqual([]);
  });

  test("queues a due job whose scan was lost, so it doesn't block the project for good", async () => {
    const queued = await queuedBy(
      [
        { id: "pending", lastScanStatus: PkiDiscoveryScanStatus.Pending, updatedAt: hoursAgo(48) },
        {
          id: "running",
          lastScanStatus: PkiDiscoveryScanStatus.Running,
          lastScanJobId: "lost-run",
          updatedAt: hoursAgo(48)
        },
        {
          id: "running-and-edited-since",
          lastScanStatus: PkiDiscoveryScanStatus.Running,
          lastScanJobId: "lost-run",
          updatedAt: hoursAgo(1)
        },
        {
          id: "lost-by-the-pass-before",
          lastScanStatus: PkiDiscoveryScanStatus.Running,
          lastScanJobId: "last-night-run",
          updatedAt: hoursAgo(23.5)
        }
      ],
      [
        { id: "lost-run", startedAt: hoursAgo(48) },
        { id: "last-night-run", startedAt: hoursAgo(23.5) }
      ]
    );

    expect(queued).toEqual(["pending", "running", "running-and-edited-since", "lost-by-the-pass-before"]);
  });
});

describe("a queued scan", () => {
  const PRIMARY = "primary";
  // The replica has not caught up with anything written since the claim.
  const worker = (onPrimary: Record<string, unknown> | undefined) => {
    const updateById = vi.fn();
    const start =
      vi.fn<(name: QueueName, handler: (job: { name: QueueJobs; data?: unknown }) => Promise<void>) => void>();
    pkiDiscoveryQueueFactory({
      pkiDiscoveryConfigDAL: {
        findById: vi.fn(async (_id: string, tx?: unknown) => (tx === PRIMARY ? onPrimary : undefined)),
        primaryNode: vi.fn(() => PRIMARY),
        transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
        updateById
      },
      pkiDiscoveryScanHistoryDAL: { updateById: vi.fn() },
      queueService: { start, queue: vi.fn() },
      cronJob: { register: vi.fn() }
    } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]).startPkiDiscoveryScanQueue();
    const [, handler] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryScan) ?? [];
    const run = () => handler?.({ name: QueueJobs.PkiDiscoveryRunScan, data: { discoveryId: "job-1" } });
    return { run, updateById };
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
    const { run, updateById } = worker(undefined);

    await run();

    expect(executeScan).not.toHaveBeenCalled();
    expect(executeHostScan).not.toHaveBeenCalled();
    expect(updateById).not.toHaveBeenCalled();
  });

  test("marks a job of a type this release can't scan as failed, so it isn't left pending", async () => {
    const { run, updateById } = worker({ id: "job-1", discoveryType: "a-newer-type" });

    await expect(run()).rejects.toThrow("Unsupported discovery type: a-newer-type");

    expect(updateById).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({ lastScanStatus: PkiDiscoveryScanStatus.Failed }),
      "tx"
    );
  });
});
