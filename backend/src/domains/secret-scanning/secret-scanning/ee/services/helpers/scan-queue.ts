import type { TDomainQueue } from "@app/domains/lib/jobs";
import { ms } from "@app/lib/ms";
import type { QueueJobs, QueueName } from "@app/queue";

import type { TFullScanJob, TProviderEventJob, TRealtimeScanJob } from "./scan-queue-types";

// Don't rename: old pods share these queues during a rolling deploy. Cast, not imported, because the queue module is in
// an import cycle with crypto.
export const SecretScanningQueues = {
  // Full and realtime scan jobs can still arrive here, from pods that queued them before those had their own queues.
  general: "secret-scanning-v2" as QueueName.SecretScanningV2,
  fullScan: "secret-scanning-v2-full-scan" as QueueName.SecretScanningV2FullScan,
  realtimeScan: "secret-scanning-v2-realtime-scan" as QueueName.SecretScanningV2RealtimeScan
};

export const SecretScanningJobs = {
  fullScan: "secret-scanning-v2-full-scan" as QueueJobs.SecretScanningV2FullScan,
  realtimeScan: "secret-scanning-v2-diff-scan" as QueueJobs.SecretScanningV2DiffScan,
  notification: "secret-scanning-v2-notification" as QueueJobs.SecretScanningV2SendNotification,
  providerEvent: "secret-scanning-v2-data-source-event" as QueueJobs.SecretScanningV2DataSourceEvent
};

// A full scan clones a whole repository, so a worker runs one at a time.
export const FULL_SCAN_WORKER_OPTIONS = { concurrency: 1, maxStalledCount: 2 };
export const REALTIME_SCAN_WORKER_OPTIONS = { concurrency: 2 };

export const STUCK_SCAN_REAPER = {
  name: "secret-scanning-stuck-scan-reaper" as const,
  pattern: "*/10 * * * *",
  runHashTtlS: 60 * 60
};
export const STUCK_SCAN_REAP_BATCH_SIZE = 100;
// Longer than submitting jobs for every scan of one request takes, so a scan still being submitted isn't sent again.
export const QUEUED_SCAN_REDELIVERY_GRACE_MS = ms("5m");

// A full scan usually dies because its worker ran out of memory on a large repository, which a retry on another pod does
// resolve. Attempts cover a run that throws. A killed process never throws, and is recovered by the stalled checker under
// `maxStalledCount` instead. The delay only has to outlast a restarting pod; nothing is held across it.
const FULL_SCAN_RETRY = { attempts: 3, backoff: { type: "fixed" as const, delay: ms("1m") } };
const PROVIDER_EVENT_RETRY = { attempts: 3, backoff: { type: "fixed" as const, delay: ms("30s") } };

export type TScanQueue = {
  // Jobs are keyed by scan, and finished ones are removed, so submitting a scan that is still waiting or running is a
  // no-op. That makes redelivering one safe: only a lost job is recreated.
  enqueueFullScan(job: TFullScanJob): Promise<void>;
  // One attempt, and nothing redelivers it.
  enqueueRealtimeScan(job: TRealtimeScanJob): Promise<void>;
  // Keyed by the provider's delivery ID, so a redelivered webhook isn't processed twice while the first is pending.
  // Processing must be safe to retry up to the point it creates something at the provider.
  enqueueProviderEvent(job: TProviderEventJob, deliveryId: string): Promise<void>;
};

export class ScanQueue implements TScanQueue {
  constructor(private readonly queueService: Pick<TDomainQueue, "queue">) {}

  async enqueueFullScan({ scanId, resourceId, dataSourceId }: TFullScanJob): Promise<void> {
    await this.queueService.queue(
      SecretScanningQueues.fullScan,
      SecretScanningJobs.fullScan,
      { scanId, resourceId, dataSourceId },
      { jobId: scanId, removeOnFail: true, ...FULL_SCAN_RETRY }
    );
  }

  async enqueueRealtimeScan(job: TRealtimeScanJob): Promise<void> {
    await this.queueService.queue(SecretScanningQueues.realtimeScan, SecretScanningJobs.realtimeScan, job, {
      jobId: job.scanId,
      removeOnFail: true
    });
  }

  async enqueueProviderEvent(job: TProviderEventJob, deliveryId: string): Promise<void> {
    await this.queueService.queue(SecretScanningQueues.general, SecretScanningJobs.providerEvent, job, {
      jobId: `secret-scanning-data-source-event-${job.dataSourceType}-${deliveryId}`,
      ...PROVIDER_EVENT_RETRY
    });
  }
}
