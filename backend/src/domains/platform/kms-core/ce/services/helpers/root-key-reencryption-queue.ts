import type { TDomainQueue } from "@app/domains/lib/jobs";
import type { QueueJobs, QueueName } from "@app/queue";

import { TRootKeyReencryptionQueue } from "../dependencies";

// Cast, not imported, because the queue module is in an import cycle with crypto.
export const RootKeyReencryptionQueues = {
  queue: "kms-root-key-reencryption" as QueueName.KmsRootKeyReencryption,
  job: "kms-root-key-reencryption-job" as QueueJobs.KmsRootKeyReencryption
};

const ROOT_KEY_REENCRYPTION_ATTEMPTS = 3;
// Long enough for a restarted pod to take a run this one cannot work on, or for a failing table to recover.
const ROOT_KEY_REENCRYPTION_BACKOFF_MS = 30_000;
// A pod killed mid-run never throws; the stalled checker hands the job to another pod, which continues from the saved
// position. A long run can meet several deploys, so allow more than the default of one.
export const ROOT_KEY_REENCRYPTION_MAX_STALLED_COUNT = 10;

export const rootKeyReencryptionJobId = (run: { fromVersion: number; toVersion: number }) =>
  `kms-root-key-reencryption-${run.fromVersion}-${run.toVersion}`;

export class RootKeyReencryptionQueue implements TRootKeyReencryptionQueue {
  constructor(private readonly queueService: Pick<TDomainQueue, "queue">) {}

  // One job per run, keyed by its versions so a run is never queued twice. Once its attempts run out, an admin starts
  // re-encryption again.
  async enqueue(run: { fromVersion: number; toVersion: number }): Promise<void> {
    await this.queueService.queue(
      RootKeyReencryptionQueues.queue,
      RootKeyReencryptionQueues.job,
      { fromVersion: run.fromVersion, toVersion: run.toVersion },
      {
        jobId: rootKeyReencryptionJobId(run),
        attempts: ROOT_KEY_REENCRYPTION_ATTEMPTS,
        backoff: { type: "exponential", delay: ROOT_KEY_REENCRYPTION_BACKOFF_MS },
        removeOnComplete: true,
        removeOnFail: true
      }
    );
  }
}
