import { beforeEach, describe, expect, test, vi } from "vitest";

import { QueueName } from "@app/queue";

import { SecretScanningScanTrigger } from "./secret-scanning-v2-enums";
import { failScan } from "./secret-scanning-v2-fns";
import { secretScanningV2QueueServiceFactory } from "./secret-scanning-v2-queue";

const provider = {
  listRawResources: vi.fn(),
  getResourceName: vi.fn(),
  getFullScanPath: vi.fn()
};

vi.mock("./secret-scanning-v2-factory", () => ({
  SECRET_SCANNING_FACTORY_MAP: new Proxy({}, { get: () => () => provider })
}));

vi.mock("./secret-scanning-v2-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./secret-scanning-v2-fns")>()),
  failScan: vi.fn(async () => true)
}));

vi.mock("@app/ee/services/secret-scanning/secret-scanning-queue/secret-scanning-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createTempFolder: vi.fn(async () => "/tmp/scan"),
  deleteTempFolder: vi.fn()
}));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ SECRET_SCANNING_CLONE_TIMEOUT: 1000, SECRET_SCANNING_SCAN_TIMEOUT: 1000 })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

type TResource = { id: string; externalId: string; name: string };

const buildQueue = (
  resources: TResource[],
  inFlightScans: { resourceId: string }[] = [],
  trigger = SecretScanningScanTrigger.Manual
) => {
  const handlers: Record<string, (job: unknown) => Promise<void>> = {};

  const secretScanningV2DAL = {
    primaryNode: vi.fn(),
    dataSources: { findById: vi.fn(async () => ({ id: "ds-1", type: "gitlab", projectId: "project-1" })) },
    resources: {
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn("tx")),
      findByDataSourceIdForUpdate: vi.fn(async () => resources),
      findById: vi.fn(async () => resources[0]),
      updateById: vi.fn()
    },
    scans: {
      find: vi.fn(async () => inFlightScans),
      insertMany: vi.fn(async (rows: { resourceId: string }[]) => rows.map((row) => ({ ...row, id: "scan-1" }))),
      findById: vi.fn(async () => ({ id: "scan-1", trigger })),
      update: vi.fn(async () => [{ id: "scan-1" }])
    }
  };

  const overrides: Record<string, unknown> = {
    secretScanningV2DAL,
    queueService: {
      queue: vi.fn(),
      start: vi.fn((name: string, handler: (job: unknown) => Promise<void>) => {
        handlers[name] = handler;
      })
    },
    keyStore: { setItemWithExpiryNX: vi.fn(async () => true), getItemPrimary: vi.fn(), deleteItem: vi.fn() }
  };
  const deps = new Proxy(overrides, {
    get: (target, key: string) => (key in target ? target[key] : new Proxy({}, { get: () => vi.fn() }))
  });

  const queue = secretScanningV2QueueServiceFactory(
    deps as unknown as Parameters<typeof secretScanningV2QueueServiceFactory>[0]
  );

  const runFullScan = () =>
    handlers[QueueName.SecretScanningV2FullScan]({
      id: "job-1",
      data: { scanId: "scan-1", resourceId: "resource-1", dataSourceId: "ds-1" },
      attemptsMade: 0,
      opts: { attempts: 1 }
    });

  return {
    queue,
    runFullScan,
    secretScanningV2DAL,
    queueService: overrides.queueService as { queue: ReturnType<typeof vi.fn> }
  };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("queueDataSourceFullScan", () => {
  test("refuses a data source with no resources without calling the provider", async () => {
    const { queue, secretScanningV2DAL, queueService } = buildQueue([]);

    await expect(
      queue.queueDataSourceFullScan({ id: "ds-1" }, { trigger: SecretScanningScanTrigger.Manual })
    ).rejects.toThrow("This data source has no resources to scan");

    expect(provider.listRawResources).not.toHaveBeenCalled();
    expect(secretScanningV2DAL.scans.insertMany).not.toHaveBeenCalled();
    expect(queueService.queue).not.toHaveBeenCalled();
  });

  test("queues the data source's own resources without calling the provider", async () => {
    const { queue, secretScanningV2DAL, queueService } = buildQueue(
      [
        { id: "resource-1", externalId: "1", name: "group/one" },
        { id: "resource-2", externalId: "2", name: "group/two" }
      ],
      [{ resourceId: "resource-2" }]
    );

    await queue.queueDataSourceFullScan({ id: "ds-1" }, { trigger: SecretScanningScanTrigger.Manual });

    expect(provider.listRawResources).not.toHaveBeenCalled();
    expect(provider.getResourceName).not.toHaveBeenCalled();
    expect(secretScanningV2DAL.scans.insertMany).toHaveBeenCalledWith(
      [expect.objectContaining({ resourceId: "resource-1" })],
      "tx"
    );
    expect(queueService.queue).toHaveBeenCalledTimes(1);
  });
});

describe("full scan job", () => {
  test("clones a renamed resource under its current name and saves the name", async () => {
    const { runFullScan, secretScanningV2DAL } = buildQueue([{ id: "resource-1", externalId: "1", name: "group/old" }]);
    provider.getResourceName.mockResolvedValue("group/new");
    provider.getFullScanPath.mockRejectedValue(new Error("stop after the clone call"));

    await expect(runFullScan()).rejects.toThrow("stop after the clone call");

    expect(provider.getResourceName).toHaveBeenCalledWith(expect.objectContaining({ id: "ds-1" }), "1", true);
    expect(secretScanningV2DAL.resources.updateById).toHaveBeenCalledWith("resource-1", { name: "group/new" });
    expect(provider.getFullScanPath).toHaveBeenCalledWith(expect.objectContaining({ resourceName: "group/new" }));
  });

  test("does not apply the provider list's filters to the first scan of a resource a push added", async () => {
    const { runFullScan } = buildQueue(
      [{ id: "resource-1", externalId: "1", name: "group/subgroup/one" }],
      [],
      SecretScanningScanTrigger.Push
    );
    provider.getResourceName.mockResolvedValue("group/subgroup/one");
    provider.getFullScanPath.mockRejectedValue(new Error("stop after the clone call"));

    await expect(runFullScan()).rejects.toThrow("stop after the clone call");

    expect(provider.getResourceName).toHaveBeenCalledWith(expect.objectContaining({ id: "ds-1" }), "1", false);
  });

  test("skips a resource the provider does not list, without a clone, a retry or an alert", async () => {
    const { runFullScan } = buildQueue([{ id: "resource-1", externalId: "1", name: "group/archived" }]);
    provider.getResourceName.mockResolvedValue(undefined);

    await runFullScan();

    expect(provider.getFullScanPath).not.toHaveBeenCalled();
    expect(failScan).toHaveBeenCalledTimes(1);
    const [, closed] = vi.mocked(failScan).mock.calls[0];
    expect(closed.statusMessage).toContain("This resource was skipped");
    expect(closed.alertDataSource).toBeUndefined();
  });
});
