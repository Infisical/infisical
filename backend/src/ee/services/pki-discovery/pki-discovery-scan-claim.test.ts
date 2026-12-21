import { QueueJobs, QueueName } from "@app/queue/queue-service";

import { pkiDiscoveryQueueFactory } from "./pki-discovery-queue";
import { pkiDiscoveryServiceFactory } from "./pki-discovery-service";
import { PkiDiscoveryScanStatus, PkiDiscoveryType, TTriggerPkiDiscoveryScanDTO } from "./pki-discovery-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const actor = { org: { id: "org-1" } } as unknown as TTriggerPkiDiscoveryScanDTO["actor"];
const IN_FLIGHT = [PkiDiscoveryScanStatus.Pending, PkiDiscoveryScanStatus.Running] as string[];

// One job row shared by triggerScan, claimScanSlot and the scheduler, written the way the SQL writes it.
const world = (initial: { lastScanStatus: string | null; lastScannedAt: Date | null }) => {
  const row = {
    id: "job-1",
    projectId: "project-1",
    name: "acm",
    discoveryType: PkiDiscoveryType.AwsAcm,
    isActive: true,
    isAutoScanEnabled: true,
    scanIntervalDays: 1,
    ...initial
  };
  const runScanQueued: string[] = [];
  let failNextAdd = false;
  const claim = () => {
    if (row.lastScanStatus && IN_FLIGHT.includes(row.lastScanStatus)) return null;
    row.lastScanStatus = PkiDiscoveryScanStatus.Pending;
    return { ...row };
  };
  const addToQueue = async (name: QueueName, job: QueueJobs, data: { discoveryId: string }) => {
    if (failNextAdd) {
      failNextAdd = false;
      throw new Error("Redis connection lost");
    }
    if (name === QueueName.PkiDiscoveryScan && job === QueueJobs.PkiDiscoveryRunScan)
      runScanQueued.push(data.discoveryId);
  };
  const pkiDiscoveryConfigDAL = {
    findById: vi.fn(async () => ({ ...row })),
    primaryNode: vi.fn(() => "primary"),
    findDueForScan: vi.fn(async () => [{ ...row }]),
    claimScanSlot: vi.fn(async () => claim()),
    claimScheduledScan: vi.fn(async () => claim()),
    releaseScanClaim: vi.fn(async (_id: string, previousStatus: string | null) => {
      if (row.lastScanStatus === PkiDiscoveryScanStatus.Pending) row.lastScanStatus = previousStatus;
    })
  };
  const service = pkiDiscoveryServiceFactory({
    pkiDiscoveryConfigDAL,
    projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn() })) },
    queuePkiDiscoveryScan: (discoveryId: string) =>
      addToQueue(QueueName.PkiDiscoveryScan, QueueJobs.PkiDiscoveryRunScan, { discoveryId })
  } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);
  const start = vi.fn<(name: QueueName, handler: (job: { name: QueueJobs }) => Promise<void>) => void>();
  pkiDiscoveryQueueFactory({
    pkiDiscoveryConfigDAL,
    queueService: { start, queue: addToQueue },
    cronJob: { register: vi.fn() }
  } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]).startPkiDiscoveryScanQueue();
  const [, handler] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryScan) ?? [];
  return {
    row,
    runScanQueued,
    failNextQueueAdd: () => {
      failNextAdd = true;
    },
    click: () => service.triggerScan({ discoveryId: "job-1", actor }),
    schedulerPass: () => handler?.({ name: QueueJobs.PkiDiscoveryScheduledScan })
  };
};

describe("scan claims shared by Run scan and the scheduler", () => {
  test("a failed queue add after the claim does not lock the job out of every later scan", async () => {
    const w = world({ lastScanStatus: PkiDiscoveryScanStatus.Failed, lastScannedAt: null });
    w.failNextQueueAdd();

    await expect(w.click()).rejects.toThrow("Redis connection lost");
    expect(w.runScanQueued).toEqual([]);

    // Nothing was queued, so nothing will ever move the job off Pending. The user retries, and the next day's
    // scheduler pass runs: at least one of them must queue a scan.
    await w.click().catch(() => undefined);
    await w.schedulerPass();
    expect(w.runScanQueued).toEqual(["job-1"]);
  });

  test("a click while the scheduler's scan of this job waits for a worker does not queue a second scan", async () => {
    const w = world({ lastScanStatus: PkiDiscoveryScanStatus.Completed, lastScannedAt: new Date("2026-12-01") });

    await w.schedulerPass();
    expect(w.runScanQueued).toEqual(["job-1"]);

    // The scheduled scan sits behind SCAN_WORKER_CONCURRENCY = 3 workers shared by every org, with
    // lastScanStatus still Completed. The user clicks Run scan.
    await w.click().catch(() => undefined);
    expect(w.runScanQueued).toEqual(["job-1"]);
  });

  test("a failed queue add in the scheduler pass leaves the job free for the next scan", async () => {
    const w = world({ lastScanStatus: PkiDiscoveryScanStatus.Failed, lastScannedAt: null });
    w.failNextQueueAdd();

    await expect(w.schedulerPass()).rejects.toThrow("Redis connection lost");
    expect(w.row.lastScanStatus).toBe(PkiDiscoveryScanStatus.Failed);

    await w.click();
    expect(w.runScanQueued).toEqual(["job-1"]);
  });
});
