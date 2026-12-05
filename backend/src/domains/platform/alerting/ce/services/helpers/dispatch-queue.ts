import type { TDomainQueue } from "@app/domains/lib/jobs";
import type { QueueJobs, QueueName } from "@app/queue";

// Don't rename: old pods share this queue during a rolling deploy. Cast, not imported, because the queue module
// is in an import cycle with crypto.
export const AlertingQueues = {
  dispatch: "alert-dispatch" as QueueName.AlertDispatch,
  dispatchJob: "alert-dispatch-job" as QueueJobs.AlertDispatch
};

// Also the job payload. Old pods read and write it, so only add optional fields.
export type TAlertDispatchJob = { alertId: string; scheduledAt?: string };

export class DispatchQueue {
  constructor(private readonly queueService: Pick<TDomainQueue, "queue">) {}

  // One job per alert id at a time: an alert still queued from the last run is not queued twice.
  async enqueue(alertIds: string[], scheduledAt: string): Promise<void> {
    await Promise.all(
      alertIds.map((alertId) =>
        this.queueService.queue(
          AlertingQueues.dispatch,
          AlertingQueues.dispatchJob,
          { alertId, scheduledAt },
          { jobId: `alert-dispatch-${alertId}`, removeOnComplete: true, removeOnFail: true, attempts: 1 }
        )
      )
    );
  }
}
