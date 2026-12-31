import { randomUUID } from "node:crypto";

import { setupRedis } from "@app/domains/lib/testing/integration";
import { getSecretScanningScanBudgetMs } from "@app/lib/config/env";

import { describeFullScanLeaseCacheContract } from "../testing/full-scan-lease-cache-contract";
import { FullScanLeaseCache } from "./full-scan-lease-cache";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: vi.fn(() => ({})),
  getSecretScanningScanBudgetMs: vi.fn(() => 90_000)
}));

describe("FullScanLeaseCache", () => {
  const redis = setupRedis();

  describeFullScanLeaseCacheContract("over the Redis key store", () => redis.newKeyStore());

  test("should let another scan take the lease once it expires", async () => {
    // Setup
    vi.mocked(getSecretScanningScanBudgetMs).mockReturnValueOnce(1000);
    const cache = new FullScanLeaseCache(await redis.newKeyStore());
    const resourceId = randomUUID();
    const nextScanId = randomUUID();
    await cache.acquire({ resourceId, scanId: randomUUID() });

    // Action
    const whileHeld = await cache.acquire({ resourceId, scanId: nextScanId });

    // Assert
    expect(whileHeld).toBe(false);
    await vi.waitFor(async () => expect(await cache.acquire({ resourceId, scanId: nextScanId })).toBe(true), {
      timeout: 5000
    });
  });
});
