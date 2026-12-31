import { randomUUID } from "node:crypto";

import { StateConflictError } from "@app/domains/lib/errors";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";

import { DataSourceMutexCache } from "../data-access/data-source-mutex-cache";

export const inMemoryMutexKeyStore = async (): Promise<TDomainKeyStore> => new InMemoryKeyStore();

export const describeDataSourceMutexCacheContract = (name: string, newKeyStore: () => Promise<TDomainKeyStore>) => {
  describe(`DataSourceMutexCache contract: ${name}`, () => {
    test("should refuse a change while another one runs, without running it", async () => {
      // Setup
      const cache = new DataSourceMutexCache(await newKeyStore());
      const dataSourceId = randomUUID();
      const refusedWork = vi.fn();

      // Action
      const refusal: unknown = await cache.runExclusive(dataSourceId, () =>
        cache.runExclusive(dataSourceId, refusedWork).catch((error: unknown) => error)
      );

      // Assert
      expect(refusal).toBeInstanceOf(StateConflictError);
      expect((refusal as Error).message).toBe(
        "This data source is being changed by another request. Wait a moment and try again."
      );
      expect(refusedWork).not.toHaveBeenCalled();
    });

    test("should release the lock when the work ends, also when it fails", async () => {
      // Setup
      const cache = new DataSourceMutexCache(await newKeyStore());
      const dataSourceId = randomUUID();
      const failing = cache.runExclusive(dataSourceId, async () => {
        throw new Error("provider is down");
      });
      await expect(failing).rejects.toThrow("provider is down");

      // Action
      const result = await cache.runExclusive(dataSourceId, async () => "done");

      // Assert
      expect(result).toBe("done");
    });

    test("should let changes to different data sources run together", async () => {
      // Setup
      const cache = new DataSourceMutexCache(await newKeyStore());

      // Action
      const result = await cache.runExclusive(randomUUID(), () => cache.runExclusive(randomUUID(), async () => "done"));

      // Assert
      expect(result).toBe("done");
    });
  });
};
