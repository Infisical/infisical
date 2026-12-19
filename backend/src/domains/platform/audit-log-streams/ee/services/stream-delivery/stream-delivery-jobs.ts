import type { TDomainCron, TDomainQueue } from "@app/domains/lib/jobs";
import { logger } from "@app/lib/logger";

import { StreamDeliveryQueues, TStreamFlushJob } from "../helpers/stream-flush-queue";
import { TStreamDeliveryService } from "./service";

const FLUSH_WORKER_CONCURRENCY = 5;

// Names and schedules are frozen: the previous release registers the same crons. The sweeper runs well inside the
// stale claim threshold, so a stuck worker is recovered within about fifteen minutes.
const STALE_CLAIM_SWEEPER_CRON = { name: "audit-log-stream-outbox-stale-claim-sweeper", pattern: "*/5 * * * *" };
const CLEANUP_CRON = { name: "audit-log-stream-outbox-cleanup", pattern: "*/15 * * * *" };
// Only has to outlive one run and its retries: the hash is keyed per scheduled fire.
const CRON_RUN_HASH_TTL_S = 60 * 60;

// The flush worker and the two outbox crons. Call once from the module's start().
export const registerStreamDeliveryJobs = (
  queueService: Pick<TDomainQueue, "start">,
  cronJob: TDomainCron,
  streamDeliveryService: TStreamDeliveryService
): void => {
  queueService.start(
    StreamDeliveryQueues.flush,
    async (job) => {
      const { streamId, orgId, provider } = job.data as TStreamFlushJob;
      try {
        await streamDeliveryService.drainStream({ streamId, orgId, provider });
      } catch (error) {
        logger.error(
          error,
          `audit-log-stream-outbox: flush worker crashed [provider=${provider}] [streamId=${streamId}] [orgId=${orgId}]`
        );
        throw error;
      }
    },
    { concurrency: FLUSH_WORKER_CONCURRENCY }
  );

  cronJob.register({
    ...STALE_CLAIM_SWEEPER_CRON,
    runHashTtlS: CRON_RUN_HASH_TTL_S,
    handler: async () => {
      await streamDeliveryService.sweepStaleClaims();
    }
  });

  cronJob.register({
    ...CLEANUP_CRON,
    runHashTtlS: CRON_RUN_HASH_TTL_S,
    handler: async () => {
      try {
        await streamDeliveryService.pruneDeliveredRows();
      } catch (error) {
        logger.error(error as Error, "audit-log-stream-outbox: cleanup prune failed");
      }
    }
  });
};
