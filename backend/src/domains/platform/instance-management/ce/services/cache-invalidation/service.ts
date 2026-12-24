import type { TDomainQueue } from "@app/domains/lib/jobs";
import { TSecretsCacheService } from "@app/domains/secrets-manager/secrets/ce/module";
import { logger } from "@app/lib/logger";

import { CacheType } from "../../models/cache-type";
import { TCacheInvalidationCache } from "../dependencies";
import { CacheInvalidationQueue } from "../helpers/cache-invalidation-queue";

// Callers check the actor is an instance admin.
export type TCacheInvalidationService = {
  // Only queues the job. isRunning turns true once it actually starts.
  startInvalidation(type: CacheType): Promise<void>;
  isRunning(): Promise<boolean>;
  // Logs failures instead of throwing, since the job is never retried.
  invalidate(): Promise<void>;
};

export class CacheInvalidationService implements TCacheInvalidationService {
  constructor(
    private readonly queueService: TDomainQueue,
    private readonly cacheInvalidationCache: TCacheInvalidationCache,
    private readonly secretsCacheService: TSecretsCacheService
  ) {}

  async startInvalidation(type: CacheType): Promise<void> {
    await this.queueService.queue(
      CacheInvalidationQueue.name,
      CacheInvalidationQueue.job,
      { data: { type } },
      // One job per type, so asking again while one is queued does nothing.
      { removeOnComplete: true, removeOnFail: true, jobId: `invalidate-cache-${type}` }
    );
  }

  isRunning(): Promise<boolean> {
    return this.cacheInvalidationCache.isRunning();
  }

  // Secret reads are the only cache there is, so every type clears them.
  async invalidate(): Promise<void> {
    try {
      await this.cacheInvalidationCache.markRunning();
      await this.secretsCacheService.clearAll();
    } catch (error) {
      logger.error(error, "Failed to invalidate cache");
    } finally {
      await this.cacheInvalidationCache.clearRunning();
    }
  }
}
