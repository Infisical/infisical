import { finishScanRun, MAX_SCANNED_TARGETS_IN_RESPONSE, summarizeScannedTargets } from "./pki-discovery-scan-run-fns";
import { PkiDiscoveryScanStatus } from "./pki-discovery-types";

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

describe("finishScanRun", () => {
  test("stores the targets as one JSON document, since a bare array would be sent as a Postgres array", async () => {
    const { deps: scanDeps, historyUpdate } = deps();
    const scannedTargets = [
      { connectionName: "prod", accountId: "111122223333", region: "us-east-1", status: "complete" as const },
      { connectionName: "prod", accountId: "111122223333", region: "eu-west-1", status: "failed" as const }
    ];

    await finishScanRun({ ...run, scannedTargets }, scanDeps);

    const [, update] = historyUpdate.mock.calls[0] as [string, { scannedTargets: unknown }];
    expect(typeof update.scannedTargets).toBe("string");
    expect(JSON.parse(update.scannedTargets as string)).toEqual(scannedTargets);
  });

  test("stores null for scan types that list no targets", async () => {
    const { deps: scanDeps, historyUpdate } = deps();

    await finishScanRun(run, scanDeps);

    expect(historyUpdate).toHaveBeenCalledWith("scan-1", expect.objectContaining({ scannedTargets: null }), "tx");
  });
});

describe("summarizeScannedTargets", () => {
  const target = (region: string, status: "complete" | "partial" | "failed") => ({
    connectionName: "aws-prod",
    accountId: "111122223333",
    region,
    status
  });

  test("returns failed and partial targets first, caps the list and reports the total", () => {
    const complete = Array.from({ length: MAX_SCANNED_TARGETS_IN_RESPONSE + 10 }, (_, index) =>
      target(`region-${index}`, "complete")
    );
    const scannedTargets = [...complete, target("eu-west-1", "partial"), target("ap-southeast-2", "failed")];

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
