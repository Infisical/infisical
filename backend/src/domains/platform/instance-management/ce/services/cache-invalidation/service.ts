import type { TDomainQueue } from "@app/domains/lib/jobs";
import { TSecretsCacheService } from "@app/domains/secrets-manager/secrets/ce/module";
import { logger } from "@app/lib/logger";

import { CacheInvalidation, CacheType } from "../../models/cache-invalidation";
import { TCacheInvalidationCache } from "../dependencies";
import { CacheInvalidationQueue } from "../helpers/cache-invalidation-queue";

// Callers check the actor is an instance admin.
export type TCacheInvalidationService = {
  // Queues the job and returns. isRunning stays true until it's done.
  startInvalidation(type: CacheType): Promise<void>;
  isRunning(): Promise<boolean>;
  // The queued job. Logs a failure instead of throwing, since the job is never retried.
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
