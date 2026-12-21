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
  test("queues every due job except one whose own scan is still pending or running", async () => {
    const dueJobs = [
      { id: "never-scanned", lastScanStatus: null },
      { id: "completed", lastScanStatus: PkiDiscoveryScanStatus.Completed },
      { id: "failed", lastScanStatus: PkiDiscoveryScanStatus.Failed },
      { id: "cancelled", lastScanStatus: PkiDiscoveryScanStatus.Cancelled },
      { id: "pending", lastScanStatus: PkiDiscoveryScanStatus.Pending },
      { id: "running", lastScanStatus: PkiDiscoveryScanStatus.Running }
    ];
    const start = vi.fn<(name: QueueName, handler: (job: { name: QueueJobs }) => Promise<void>) => void>();
    const queue = vi.fn<(name: QueueName, job: QueueJobs, data: { discoveryId: string }) => Promise<void>>();
    pkiDiscoveryQueueFactory({
      pkiDiscoveryConfigDAL: { findDueForScan: vi.fn(async () => dueJobs) },
      queueService: { start, queue },
      cronJob: { register: vi.fn() }
    } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]).startPkiDiscoveryScanQueue();
    const [, handler] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryScan) ?? [];

    await handler?.({ name: QueueJobs.PkiDiscoveryScheduledScan });

    expect(queue.mock.calls.map(([, , { discoveryId }]) => discoveryId)).toEqual([
      "never-scanned",
      "completed",
      "failed",
      "cancelled"
    ]);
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
