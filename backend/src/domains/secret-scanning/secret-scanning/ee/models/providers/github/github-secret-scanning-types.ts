import { PushEvent, Repository } from "@octokit/webhooks-types";
import { z } from "zod";

import { TGitHubRadarConnection } from "@app/domains/platform/app-connections/ce/module";

import { TConnectedDataSource } from "../../connected-data-source";
import { SecretScanningDataSource } from "../../secret-scanning-enums";
import { GitHubPullRequestEvent } from "./github-secret-scanning-enums";
import {
  GitHubDataSourceConfigSchema,
  GitHubDataSourceListItemSchema,
  GitHubDataSourceSchema,
  GitHubFindingSchema,
  GitHubPullRequestScanMetadataSchema
} from "./github-secret-scanning-schemas";

export type TGitHubDataSource = z.infer<typeof GitHubDataSourceSchema>;

export type TGitHubDataSourceConfig = z.infer<typeof GitHubDataSourceConfigSchema>;

export type TGitHubDataSourceListItem = z.infer<typeof GitHubDataSourceListItemSchema>;

export type TGitHubFinding = z.infer<typeof GitHubFindingSchema>;

export type TGitHubConnectedDataSource = TConnectedDataSource<TGitHubDataSourceConfig, TGitHubRadarConnection>;

export type TGitHubPullRequestScanMetadata = z.infer<typeof GitHubPullRequestScanMetadataSchema>;

// Carries everything needed to report on the check run, so a scan whose data source was deleted can still close it.
export type TGitHubPullRequestScanPayload = {
  installationId: string;
  repository: Pick<Repository, "id" | "full_name">;
  pullRequest: {
    number: number;
    baseSha: string;
    headSha: string;
  };
  checkRunId: number;
  // The data source's findings page for the repository, linked from the check's summary.
  findingsUrl?: string;
  // The pull request's last completed check that scanned every commit it listed, so this one skips the commits it listed
  // and carries the locations it matched there.
  previousScan?: { baseSha: string; headSha: string; scanSettingsDigest: string; fingerprints: string[] };
};

export type TQueueGitHubResourceDiffScan = {
  dataSourceType: SecretScanningDataSource.GitHub;
  payload: PushEvent | TGitHubPullRequestScanPayload;
  dataSourceId: string;
  resourceId: string;
  scanId: string;
};

export type TGitHubOversizedFile = {
  commitSha: string;
  filename: string;
};

export type TGitHubRealtimeScanDetails = {
  scannedCommitCount: number;
  totalCommitCount: number;
  skippedMergeCommitCount?: number;
  // Commits of the pull request an earlier check already scanned, so this scan didn't, and the locations that check
  // matched in them, which count as matched by this one.
  covered?: { commitShas: string[]; fingerprints: string[] };
  oversizedFiles: TGitHubOversizedFile[];
  // Commits that change more files than GitHub lists, so only the listed files were scanned.
  truncatedCommitShas: string[];
  // Digest of what decides a scan's result besides the commits (the merge commit setting and the scan configuration), so
  // a later check only skips commits scanned the same way.
  scanSettingsDigest?: string;
};

// Webhook events are reduced to what processing them needs, so the queue never holds GitHub's full payload.
export type TQueueGitHubPullRequestEvent = {
  installationId: number;
  repository: Pick<Repository, "id" | "full_name">;
} & (
  | {
      event: GitHubPullRequestEvent.PullRequest;
      pullRequest: TGitHubPullRequestScanPayload["pullRequest"];
      isFromFork: boolean;
      // The head before a push to the pull request; opening or reopening one has none.
      previousHeadSha?: string;
    }
  | { event: GitHubPullRequestEvent.CheckRunRerequested; checkRunId: number; externalId: string | null }
  | { event: GitHubPullRequestEvent.CheckSuiteRerequested; checkSuiteId: number }
  | {
      event: GitHubPullRequestEvent.CheckRunRequestedAction;
      checkRunId: number;
      externalId: string | null;
      action: string;
      sender: { id: number; login: string };
    }
);

export type TQueueGitHubDataSourceEvent = {
  dataSourceType: SecretScanningDataSource.GitHub;
  event: TQueueGitHubPullRequestEvent;
};
