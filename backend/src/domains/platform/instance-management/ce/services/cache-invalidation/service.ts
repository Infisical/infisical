import type { TDomainQueue } from "@app/domains/lib/jobs";
import { TSecretsCacheService } from "@app/domains/secrets-manager/secrets/ce/module";
import { logger } from "@app/lib/logger";

import { CacheInvalidation, CacheType } from "../../models/cache-invalidation";
import { TCacheInvalidationCache } from "../dependencies";
import { CacheInvalidationQueue } from "../helpers/cache-invalidation-queue";

// Clearing the instance's caches from the admin console. Callers check that the actor is an instance admin.
export type TCacheInvalidationService = {
  // Queues the clearing and returns; isRunning reports it until it finishes.
  startInvalidation(type: CacheType): Promise<void>;
  isRunning(): Promise<boolean>;
  // The queued job. A failure is logged, not thrown: the job is never retried.
  invalidate(type: CacheType): Promise<void>;
};

export class CacheInvalidationService implements TCacheInvalidationService {
  constructor(
    private readonly queueService: TDomainQueue,
    private readonly cacheInvalidationCache: TCacheInvalidationCache,
    private readonly secretsCacheService: TSecretsCacheService
  ) {}

  async startInvalidation(type: CacheType): Promise<void> {
    const invalidation = CacheInvalidation.create(type);
    await this.queueService.queue(
      CacheInvalidationQueue.name,
      CacheInvalidationQueue.job,
      { data: { type: invalidation.type } },
      { removeOnComplete: true, removeOnFail: true, jobId: invalidation.jobId }
    );
  }

  isRunning(): Promise<boolean> {
    return this.cacheInvalidationCache.isRunning();
  }

  async invalidate(type: CacheType): Promise<void> {
    try {
      const invalidation = CacheInvalidation.create(type);
      await this.cacheInvalidationCache.markRunning();
      if (invalidation.clearsSecrets()) await this.secretsCacheService.clearAll();
    } catch (error) {
      logger.error(error, "Failed to invalidate cache");
    } finally {
      await this.cacheInvalidationCache.clearRunning();
    }
  }
}
