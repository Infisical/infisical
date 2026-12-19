import type { TDomainQueue } from "@app/domains/lib/jobs";
import { logger } from "@app/lib/logger";
import type { QueueJobs, QueueName } from "@app/queue";

import type { LogProvider } from "../../models/audit-log-stream";
import type { TStreamFlushDebounceCache } from "../dependencies";

// Don't rename: old pods share this queue during a rolling deploy. Cast, not imported, because the queue module
// is in an import cycle with crypto.
export const StreamDeliveryQueues = {
  flush: "audit-log-stream-outbox" as QueueName.AuditLogStreamOutbox,
  flushJob: "audit-log-stream-flush" as QueueJobs.AuditLogStreamFlush
};

// Also the job payload. Old pods read the provider from it and skip a job without one, so only add optional fields.
export type TStreamFlushJob = { streamId: string; orgId: string; provider: LogProvider };

// The first writer for a stream enqueues a flush delayed by this window; writers within it are covered by that job.
const FLUSH_DEBOUNCE_MS = 5_000;

export class StreamFlushQueue {
  constructor(
    private readonly debounceCache: TStreamFlushDebounceCache,
    private readonly queueService: Pick<TDomainQueue, "queue">
  ) {}

  // False when another writer already covered the window, or the enqueue failed. The job id dedups a flush already
  // waiting for the stream, and retry state lives on the rows.
  async wake({ streamId, orgId, provider }: TStreamFlushJob): Promise<boolean> {
    if (!(await this.debounceCache.claim(streamId, FLUSH_DEBOUNCE_MS))) return false;

    try {
      await this.queueService.queue(
        StreamDeliveryQueues.flush,
        StreamDeliveryQueues.flushJob,
        // The queue's payload type still names the legacy provider enum, which has the same values.
        { streamId, orgId, provider } as never,
        { jobId: `flush-${streamId}`, delay: FLUSH_DEBOUNCE_MS, removeOnComplete: true, removeOnFail: true }
      );
    } catch (error) {
      logger.error(
        error,
        `audit-log-stream-outbox: failed to enqueue flush job [provider=${provider}] [streamId=${streamId}] [orgId=${orgId}]`
      );
      return false;
    }
    return true;
  }
}
