import {
  discardScanRunIfDeleted,
  finishScanRun,
  MAX_SCANNED_TARGETS_IN_RESPONSE,
  PkiDiscoveryScannedTargetStatus,
  startScanRun,
  summarizeScannedTargets
} from "./pki-discovery-scan-run-fns";
import { PkiDiscoveryScanStatus } from "./pki-discovery-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const deps = () => {
  const historyUpdate = vi.fn();
  return {
    historyUpdate,
    deps: {
      pkiDiscoveryConfigDAL: {
        transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
        updateById: vi.fn(),
        findById: vi.fn()
      },
      pkiDiscoveryScanHistoryDAL: { create: vi.fn(), updateById: historyUpdate, deleteById: vi.fn() }
    } as unknown as Parameters<typeof finishScanRun>[1]
  };
};

const run = {
  discoveryId: "discovery-1",
  scanHistoryId: "scan-1",
  status: PkiDiscoveryScanStatus.Completed,
  completedAt: new Date("2026-12-18T00:00:00Z"),
  targetsScannedCount: 2,
  certificatesFoundCount: 0,
  installationsFoundCount: 0,
  errorMessage: null
};

describe("startScanRun", () => {
  test("records when the scan started as the scan's age", async () => {
    const { deps: scanDeps } = deps();
    vi.mocked(scanDeps.pkiDiscoveryScanHistoryDAL.create).mockResolvedValue({ id: "scan-1" } as never);
    const startedAt = new Date("2026-12-18T00:00:00Z");

    await startScanRun("discovery-1", startedAt, scanDeps);

    expect(scanDeps.pkiDiscoveryConfigDAL.updateById).toHaveBeenCalledWith(
      "discovery-1",
      { lastScanStatus: PkiDiscoveryScanStatus.Running, lastScanJobId: "scan-1", lastScanQueuedAt: startedAt },
      "tx"
    );
  });
});

describe("finishScanRun", () => {
  test("stores the targets as one JSON document, since a bare array would be sent as a Postgres array", async () => {
    const { deps: scanDeps, historyUpdate } = deps();
    const scannedTargets = [
      {
        connectionName: "prod",
        accountId: "111122223333",
        region: "us-east-1",
        status: PkiDiscoveryScannedTargetStatus.Complete
      },
      {
        connectionName: "prod",
        accountId: "111122223333",
        region: "eu-west-1",
        status: PkiDiscoveryScannedTargetStatus.Failed
      }
    ];

    await finishScanRun({ ...run, scannedTargets }, scanDeps);

    const [, update] = historyUpdate.mock.calls[0] as [string, { scannedTargets: unknown }];
    expect(typeof update.scannedTargets).toBe("string");
    expect(JSON.parse(update.scannedTargets as string)).toEqual(scannedTargets);
  });

  test("starts the manual scan cooldown only when the run completed", async () => {
    const completed = deps();
    const failed = deps();

    await finishScanRun(run, completed.deps);
    await finishScanRun({ ...run, status: PkiDiscoveryScanStatus.Failed }, failed.deps);

    expect(completed.deps.pkiDiscoveryConfigDAL.updateById).toHaveBeenCalledWith(
      "discovery-1",
      expect.objectContaining({ lastScanStatus: PkiDiscoveryScanStatus.Completed, lastScannedAt: run.completedAt }),
      "tx"
    );
    const [, failedUpdate] = vi.mocked(failed.deps.pkiDiscoveryConfigDAL.updateById).mock.calls[0];
    expect(failedUpdate).toMatchObject({ lastScanStatus: PkiDiscoveryScanStatus.Failed });
    expect(failedUpdate).not.toHaveProperty("lastScannedAt");
  });

  test("stores null for scan types that list no targets", async () => {
    const { deps: scanDeps, historyUpdate } = deps();

    await finishScanRun(run, scanDeps);

    expect(historyUpdate).toHaveBeenCalledWith("scan-1", expect.objectContaining({ scannedTargets: null }), "tx");
  });
});

describe("summarizeScannedTargets", () => {
  const target = (region: string, status: PkiDiscoveryScannedTargetStatus) => ({
    connectionName: "aws-prod",
    accountId: "111122223333",
    region,
    status
  });

  test("returns failed and partial targets first, caps the list and reports the total", () => {
    const complete = Array.from({ length: MAX_SCANNED_TARGETS_IN_RESPONSE + 10 }, (_, index) =>
      target(`region-${index}`, PkiDiscoveryScannedTargetStatus.Complete)
    );
    const scannedTargets = [
      ...complete,
      target("eu-west-1", PkiDiscoveryScannedTargetStatus.Partial),
      target("ap-southeast-2", PkiDiscoveryScannedTargetStatus.Failed)
    ];

    const summary = summarizeScannedTargets({ id: "scan-1", scannedTargets });

    expect(summary.scannedTargetsCount).toBe(scannedTargets.length);
    expect(summary.scannedTargets).toHaveLength(MAX_SCANNED_TARGETS_IN_RESPONSE);
    expect(summary.scannedTargets?.slice(0, 3).map(({ region }) => region)).toEqual([
      "ap-southeast-2",
      "eu-west-1",
      "region-0"
    ]);
  });

  test("leaves a scan that recorded no targets without a count", () => {
    expect(summarizeScannedTargets({ id: "scan-1", scannedTargets: null })).toMatchObject({
      scannedTargets: null,
      scannedTargetsCount: null
    });
  });
});

describe("discardScanRunIfDeleted", () => {
  const PRIMARY = "primary";
  const runDeps = (onPrimary: unknown, onReplica: unknown) => {
    const deleteById = vi.fn();
    return {
      deleteById,
      discardDeps: {
        pkiDiscoveryConfigDAL: {
          findById: vi.fn(async (_id: string, tx?: unknown) => (tx === PRIMARY ? onPrimary : onReplica)),
          primaryNode: vi.fn(() => PRIMARY)
        },
        pkiDiscoveryScanHistoryDAL: { deleteById }
      } as unknown as Parameters<typeof discardScanRunIfDeleted>[2]
    };
  };

  test("keeps the run of a job the replica hasn't received yet", async () => {
    const { discardDeps, deleteById } = runDeps({ id: "discovery-1" }, undefined);

    await expect(discardScanRunIfDeleted("discovery-1", "history-1", discardDeps)).resolves.toBe(false);
    expect(deleteById).not.toHaveBeenCalled();
  });

  test("discards the run of a job deleted while the replica still shows it", async () => {
    const { discardDeps, deleteById } = runDeps(undefined, { id: "discovery-1" });

    await expect(discardScanRunIfDeleted("discovery-1", "history-1", discardDeps)).resolves.toBe(true);
    expect(deleteById).toHaveBeenCalledWith("history-1");
  });
});
