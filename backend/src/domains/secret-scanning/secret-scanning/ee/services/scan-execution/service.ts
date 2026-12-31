import type { TFullScanJob, TJobRun, TNotificationJob, TRealtimeScanJob } from "../helpers/scan-queue-types";

// Runs scan jobs. Each returns when there is nothing left to do, such as when the data source was deleted, and throws to
// have the queue retry; only the last attempt closes the scan as failed.
export type TScanExecutionService = {
  // One at a time per resource. Saves each batch of commits on its own, so an attempt that dies resumes there.
  runFullScan(run: TJobRun<TFullScanJob>): Promise<void>;
  runRealtimeScan(run: TJobRun<TRealtimeScanJob>): Promise<void>;
  // Hands a job a pod of the previous release queued to TSecretScanningLegacyPorts.processNotification. Skips it, with
  // an info log, when the data source is gone from the primary: the notification would link to nothing.
  drainNotification(job: TNotificationJob): Promise<void>;
};
