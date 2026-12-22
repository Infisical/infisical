import type { TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeSecretsCacheService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-cache-service";

import { CacheInvalidationCache } from "../../data-access/cache-invalidation-cache";
import { CacheType } from "../../models/cache-invalidation";
import { CacheInvalidationQueue } from "../helpers/cache-invalidation-queue";
import { CacheInvalidationService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const arrange = () => {
  const keyStore = new InMemoryKeyStore();
  const queue = new FakeQueue();
  const secretsCache = new FakeSecretsCacheService();
  const service = new CacheInvalidationService(
    queue as unknown as TDomainQueue,
    new CacheInvalidationCache(keyStore),
    secretsCache
  );
  return { keyStore, queue, secretsCache, service };
};

describe("CacheInvalidationService.startInvalidation", () => {
  test("should queue one job per cache type on the queue the previous release reads", async () => {
    // Setup
    const { service, queue } = arrange();

    // Action
    await service.startInvalidation(CacheType.SECRETS);

    // Assert
    expect(queue.jobs).toEqual([
      {
        queue: "invalidate-cache",
        data: { data: { type: "secrets" } },
        opts: { removeOnComplete: true, removeOnFail: true, jobId: "invalidate-cache-secrets" }
      }
    ]);
    expect(CacheInvalidationQueue).toEqual({ name: "invalidate-cache", job: "invalidate-cache" });
  });

  test("should refuse an unknown cache type and queue nothing", async () => {
    // Setup
    const { service, queue } = arrange();

    // Action
    const result = service.startInvalidation("projects" as CacheType);

    // Assert
    await expect(result).rejects.toThrow("Unknown cache type 'projects'");
    expect(queue.jobs).toEqual([]);
  });
});

describe("CacheInvalidationService.invalidate", () => {
  test.each([[CacheType.ALL], [CacheType.SECRETS]])(
    "should have Secrets Manager clear its cache once for type %s and leave no running flag",
    async (type) => {
      // Setup
      const { service, secretsCache } = arrange();

      // Action
      await service.invalidate(type);

      // Assert
      expect(secretsCache.clears).toBe(1);
      expect(await service.isRunning()).toBe(false);
    }
  );

  test("should clear the running flag and not throw when clearing the cache fails", async () => {
    // Setup
    const { service, secretsCache } = arrange();
    secretsCache.failure = new Error("redis is down");

    // Action
    await service.invalidate(CacheType.ALL);

    // Assert
    expect(await service.isRunning()).toBe(false);
  });
});

describe("CacheInvalidationService.isRunning", () => {
  test("should report a run from the flag the previous release sets", async () => {
    // Setup
    const { service, keyStore } = arrange();
    await keyStore.setItemWithExpiry("invalidating-cache", 1800, "true");

    // Action
    const running = await service.isRunning();

    // Assert
    expect(running).toBe(true);
  });
});
