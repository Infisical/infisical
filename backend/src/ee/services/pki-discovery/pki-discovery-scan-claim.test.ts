import { QueueJobs, QueueName } from "@app/queue/queue-service";

import { pkiDiscoveryQueueFactory } from "./pki-discovery-queue";
import { isScanInFlight } from "./pki-discovery-scan-run-fns";
import { pkiDiscoveryServiceFactory } from "./pki-discovery-service";
import { PkiDiscoveryScanStatus, PkiDiscoveryType, TTriggerPkiDiscoveryScanDTO } from "./pki-discovery-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const actor = { org: { id: "org-1" } } as unknown as TTriggerPkiDiscoveryScanDTO["actor"];
const IN_FLIGHT = [PkiDiscoveryScanStatus.Pending, PkiDiscoveryScanStatus.Running] as string[];
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);

// One job row shared by triggerScan, claimScanSlot and the scheduler, written the way the SQL writes it.
const world = (initial: {
  lastScanStatus: string | null;
  lastScannedAt: Date | null;
  lastScanQueuedAt?: Date | null;
  updatedAt?: Date;
}) => {
  const row = {
    id: "job-1",
    projectId: "project-1",
    name: "acm",
    discoveryType: PkiDiscoveryType.AwsAcm,
    isActive: true,
    isAutoScanEnabled: true,
    scanIntervalDays: 1,
    lastScanQueuedAt: null as Date | null,
    gatewayId: "gateway-1" as string | null,
    updatedAt: new Date(),
    ...initial
  };
  const runScanQueued: string[] = [];
  let failNextAdd = false;
  // As the update trigger does, every write moves updatedAt.
  const write = (fields: Partial<typeof row>) => Object.assign(row, fields, { updatedAt: new Date() });
  const queuedAt = (job: { lastScanQueuedAt: Date | null; updatedAt: Date }) => job.lastScanQueuedAt ?? job.updatedAt;
  const claim = () => {
    if (row.lastScanStatus && IN_FLIGHT.includes(row.lastScanStatus) && queuedAt(row) > hoursAgo(20)) return null;
    const claimedAt = new Date();
    write({ lastScanStatus: PkiDiscoveryScanStatus.Pending, lastScanQueuedAt: claimedAt });
    return claimedAt;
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
    findScanTimes: vi.fn(async () => new Map()),
    findInFlightScans: vi.fn(async () => [{ ...row }].filter(isScanInFlight)),
    claimScanSlot: vi.fn(async () => claim()),
    releaseScanClaim: vi.fn(async (_id: string, claimedAt: Date, previous: typeof row) => {
      if (row.lastScanStatus === PkiDiscoveryScanStatus.Pending && row.lastScanQueuedAt === claimedAt)
        write({ lastScanStatus: previous.lastScanStatus, lastScanQueuedAt: queuedAt(previous) });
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
    deleteGateway: () => write({ gatewayId: null }),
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

  describe.each([PkiDiscoveryScanStatus.Pending, PkiDiscoveryScanStatus.Running])(
    "a job left %s by a scan that was lost",
    (lastScanStatus) => {
      const stuck = () =>
        world({ lastScanStatus, lastScannedAt: null, lastScanQueuedAt: hoursAgo(21), updatedAt: hoursAgo(21) });

      test("can be run again by hand after its gateway is deleted", async () => {
        const w = stuck();
        w.deleteGateway();

        await w.click();

        expect(w.runScanQueued).toEqual(["job-1"]);
      });

      test("is picked up by the daily pass after its gateway is deleted", async () => {
        const w = stuck();
        w.deleteGateway();

        await w.schedulerPass();

        expect(w.runScanQueued).toEqual(["job-1"]);
      });

      test("starts one scan when Run scan is clicked twice at once", async () => {
        const w = stuck();

        const clicks = await Promise.allSettled([w.click(), w.click()]);

        expect(clicks.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
        expect(w.runScanQueued).toEqual(["job-1"]);
      });

      test("can be run again at once after a click whose queue add failed", async () => {
        const w = stuck();
        w.failNextQueueAdd();

        await expect(w.click()).rejects.toThrow("Redis connection lost");
        await w.click();

        expect(w.runScanQueued).toEqual(["job-1"]);
      });
    }
  );

  test("a failed queue add in the scheduler pass leaves the job free for the next scan", async () => {
    const w = world({ lastScanStatus: PkiDiscoveryScanStatus.Failed, lastScannedAt: null });
    w.failNextQueueAdd();

    await expect(w.schedulerPass()).rejects.toThrow("Redis connection lost");
    expect(w.row.lastScanStatus).toBe(PkiDiscoveryScanStatus.Failed);

    await w.click();
    expect(w.runScanQueued).toEqual(["job-1"]);
  });

  test("a scheduled scan waiting for a worker does not refuse manual scans of other jobs in the project", async () => {
    const job = (id: string, autoScan: boolean) => ({
      id,
      projectId: "project-1",
      name: id,
      discoveryType: PkiDiscoveryType.AwsAcm,
      isActive: true,
      isAutoScanEnabled: autoScan,
      scanIntervalDays: autoScan ? 1 : null,
      lastScanStatus: PkiDiscoveryScanStatus.Completed as string | null,
      lastScannedAt: new Date("2026-12-01")
    });
    const rows = [job("scheduled-job", true), job("manual-job", false)];
    const byId = (id: string) => rows.find((r) => r.id === id) ?? rows[0];
    const idle = (r: { lastScanStatus: string | null }) => !r.lastScanStatus || !IN_FLIGHT.includes(r.lastScanStatus);
    const claimOwn = (id: string) => {
      const r = byId(id);
      if (!idle(r)) return null;
      r.lastScanStatus = PkiDiscoveryScanStatus.Pending;
      return new Date();
    };
    const queued: string[] = [];
    const dal = {
      findById: vi.fn(async (id: string) => ({ ...byId(id) })),
      primaryNode: vi.fn(() => "primary"),
      findDueForScan: vi.fn(async () => rows.filter((r) => r.isAutoScanEnabled).map((r) => ({ ...r }))),
      claimScanSlot: vi.fn(async (id: string, projectId: string) =>
        rows.some((o) => o.id !== id && o.projectId === projectId && !idle(o)) ? null : claimOwn(id)
      ),
      releaseScanClaim: vi.fn(),
      findScanTimes: vi.fn(async () => new Map()),
      findInFlightScans: vi.fn(async () => rows.filter((r) => !idle(r)))
    };
    const add = async (_name: QueueName, jobName: QueueJobs, data: { discoveryId: string }) => {
      if (jobName === QueueJobs.PkiDiscoveryRunScan) queued.push(data.discoveryId);
    };
    const start = vi.fn<(name: QueueName, handler: (j: { name: QueueJobs }) => Promise<void>) => void>();
    pkiDiscoveryQueueFactory({
      pkiDiscoveryConfigDAL: dal,
      queueService: { start, queue: add },
      cronJob: { register: vi.fn() }
    } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]).startPkiDiscoveryScanQueue();
    const service = pkiDiscoveryServiceFactory({
      pkiDiscoveryConfigDAL: dal,
      projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn() })) },
      queuePkiDiscoveryScan: (discoveryId: string) =>
        add(QueueName.PkiDiscoveryScan, QueueJobs.PkiDiscoveryRunScan, { discoveryId })
    } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);
    const [, handler] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryScan) ?? [];

    await handler?.({ name: QueueJobs.PkiDiscoveryScheduledScan });
    expect(queued).toEqual(["scheduled-job"]);

    await expect(service.triggerScan({ discoveryId: "manual-job", actor })).resolves.toMatchObject({
      message: "Scan queued successfully"
    });
    expect(queued).toEqual(["scheduled-job", "manual-job"]);
  });
});
