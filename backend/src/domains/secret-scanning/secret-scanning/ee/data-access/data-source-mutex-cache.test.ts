import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { logger } from "@app/lib/logger";

import {
  describeDataSourceMutexCacheContract,
  inMemoryMutexKeyStore
} from "../testing/data-source-mutex-cache-contract";
import { DataSourceMutexCache } from "./data-source-mutex-cache";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

describeDataSourceMutexCacheContract("in memory", inMemoryMutexKeyStore);

describe("DataSourceMutexCache.runExclusive", () => {
  test("should take the previous release's lock for a minute", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const acquireLock = vi.spyOn(keyStore, "acquireLock");

    // Action
    await new DataSourceMutexCache(keyStore).runExclusive("source", async () => undefined);

    // Assert
    expect(acquireLock).toHaveBeenCalledWith(["secret-scanning-v2-data-source-mutex-source"], 60_000);
  });

  test("should keep the work's result and only log when the lock can't be released", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    vi.spyOn(keyStore, "acquireLock").mockResolvedValue({
      release: () => Promise.reject(new Error("lock expired"))
    });

    // Action
    const result = await new DataSourceMutexCache(keyStore).runExclusive("source", async () => "done");

    // Assert
    expect(result).toBe("done");
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});
