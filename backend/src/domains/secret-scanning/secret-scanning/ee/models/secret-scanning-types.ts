import { z } from "zod";

import {
  TBitbucketConnectedDataSource,
  TBitbucketDataSource,
  TBitbucketDataSourceConfig,
  TBitbucketDataSourceCredentials,
  TBitbucketDataSourceListItem,
  TBitbucketFinding,
  TQueueBitbucketResourceDiffScan
} from "./providers/bitbucket/bitbucket-secret-scanning-types";
import {
  TGitHubConnectedDataSource,
  TGitHubDataSource,
  TGitHubDataSourceConfig,
  TGitHubDataSourceListItem,
  TGitHubFinding,
  TGitHubRealtimeScanDetails,
  TQueueGitHubDataSourceEvent,
  TQueueGitHubResourceDiffScan
} from "./providers/github/github-secret-scanning-types";
import {
  TGitLabConnectedDataSource,
  TGitLabDataSource,
  TGitLabDataSourceConfig,
  TGitLabDataSourceCredentials,
  TGitLabDataSourceListItem,
  TGitLabFinding,
  TQueueGitLabResourceDiffScan
} from "./providers/gitlab/gitlab-secret-scanning-types";
import { GitRepositoryScanFindingDetailsSchema, SecretScanningFindingLocationSchema } from "./secret-scanning-schemas";

export type TSecretScanningDataSource = TGitHubDataSource | TBitbucketDataSource | TGitLabDataSource;

export type TSecretScanningDataSourceConfig =
  | TGitHubDataSourceConfig
  | TBitbucketDataSourceConfig
  | TGitLabDataSourceConfig;

export type TSecretScanningConnectedDataSource =
  | TGitHubConnectedDataSource
  | TBitbucketConnectedDataSource
  | TGitLabConnectedDataSource;

export type TSecretScanningDataSourceListItem =
  | TGitHubDataSourceListItem
  | TBitbucketDataSourceListItem
  | TGitLabDataSourceListItem;

export type TSecretScanningDataSourceCredentials = TBitbucketDataSourceCredentials | TGitLabDataSourceCredentials;

export type TSecretScanningFinding = TGitHubFinding | TBitbucketFinding | TGitLabFinding;

export type TSecretScanningFindingLocation = z.infer<typeof SecretScanningFindingLocationSchema>;

export type TGitRepositoryScanFindingDetails = z.infer<typeof GitRepositoryScanFindingDetailsSchema>;

export type TQueueSecretScanningResourceDiffScan =
  | TQueueGitHubResourceDiffScan
  | TQueueBitbucketResourceDiffScan
  | TQueueGitLabResourceDiffScan;

export type TRealtimeScanPayload = TQueueSecretScanningResourceDiffScan["payload"];

// Webhook events a provider processes in the background, beyond the pushes every provider scans.
export type TQueueSecretScanningDataSourceEvent = TQueueGitHubDataSourceEvent;

// What a provider learned about the scanned changes beyond the findings, for the scan's report.
export type TRealtimeScanDetails = TGitHubRealtimeScanDetails;

// Commits an earlier scan of the resource already scanned, so this one didn't.
export type TCoveredCommits = NonNullable<TRealtimeScanDetails["covered"]>;
