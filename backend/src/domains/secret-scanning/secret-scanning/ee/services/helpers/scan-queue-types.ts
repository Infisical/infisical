import type { TSecretScanningDataSources } from "@app/db/schemas";

import type { SecretScanningScanStatus } from "../../models/secret-scanning-enums";
import type {
  TQueueSecretScanningDataSourceEvent,
  TQueueSecretScanningResourceDiffScan
} from "../../models/secret-scanning-types";

// Job payloads, shared with the pods of the previous release: only add optional fields.

export type TFullScanJob = {
  dataSourceId: string;
  resourceId: string;
  scanId: string;
};

export type TRealtimeScanJob = TQueueSecretScanningResourceDiffScan;

export type TProviderEventJob = TQueueSecretScanningDataSourceEvent;

// `dataSource` is a snapshot of the row from when the scan finished.
export type TNotificationJob = {
  dataSource: TSecretScanningDataSources;
  resourceName: string;
} & (
  | { status: SecretScanningScanStatus.Failed; errorMessage: string }
  | {
      status: SecretScanningScanStatus.Completed;
      numberOfSecrets: number;
      scanId: string;
      isDiffScan: boolean;
      authorName?: string;
      authorEmail?: string;
    }
);

// `attemptsMade` counts the runs before this one, and `attemptLimit` how many there can be.
export type TJobRun<TData> = { jobId?: string; data: TData; attemptsMade: number; attemptLimit: number };
