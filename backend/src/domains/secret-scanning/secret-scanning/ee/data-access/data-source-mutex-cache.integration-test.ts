import { randomUUID } from "node:crypto";

import { setupRedis } from "@app/domains/lib/testing/integration";

import { describeDataSourceMutexCacheContract } from "../testing/data-source-mutex-cache-contract";
import { DataSourceMutexCache } from "./data-source-mutex-cache";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

describe("DataSourceMutexCache", () => {
  const redis = setupRedis();

  describeDataSourceMutexCacheContract("over the Redis key store", () => redis.newKeyStore());

  test("should let the next change in once the lock expired, without failing the slow one", async () => {
    // Setup
    const keyStore = await redis.newKeyStore();
    const cache = new DataSourceMutexCache({
      ...keyStore,
      acquireLock: (resources, _ttlMs, settings) => keyStore.acquireLock(resources, 100, settings)
    });
    const dataSourceId = randomUUID();

    // Action
    const result = await cache.runExclusive(dataSourceId, () =>
      vi.waitFor(() => cache.runExclusive(dataSourceId, async () => "next in"), { timeout: 5000 })
    );

    // Assert
    expect(result).toBe("next in");
  });
});
