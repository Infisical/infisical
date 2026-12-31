import { z } from "zod";

import { crypto } from "@app/lib/crypto";

import { Scan } from "../../scan";
import { commitShaOf, TScannedLocation } from "../../scan-match";
import {
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanTrigger
} from "../../secret-scanning-enums";
import { GitHubPullRequestScanMetadataSchema } from "./github-secret-scanning-schemas";
import {
  TGitHubPullRequestScanMetadata,
  TGitHubPullRequestScanPayload,
  TGitHubRealtimeScanDetails,
  TQueueGitHubResourceDiffScan
} from "./github-secret-scanning-types";

// The statuses a pull request check can be skipped with; each is offered as a button on a failing check, and its
// value is the button's identifier (GitHub allows 20 characters for a label or identifier, 40 for a description).
export const PULL_REQUEST_CHECK_SKIP_ACTIONS = {
  [SecretScanningFindingStatus.FalsePositive]: {
    label: "Skip: False positive",
    description: "Mark the findings as false positives"
  },
  [SecretScanningFindingStatus.Ignore]: {
    label: "Skip: Ignore",
    description: "Ignore the findings"
  }
} as const;

export type TPullRequestCheckSkipStatus = keyof typeof PULL_REQUEST_CHECK_SKIP_ACTIONS;

type TPreviousPullRequestScan = NonNullable<TGitHubPullRequestScanPayload["previousScan"]>;

export const isPullRequestCheckSkipStatus = (
  status: string | null | undefined
): status is TPullRequestCheckSkipStatus =>
  Boolean(status) && Object.keys(PULL_REQUEST_CHECK_SKIP_ACTIONS).includes(status as string);

export const isGitHubPullRequestScanPayload = (
  payload: TQueueGitHubResourceDiffScan["payload"]
): payload is TGitHubPullRequestScanPayload => "pullRequest" in payload && "checkRunId" in payload;

// The external ID of a check run is the ID of the scan it was created for. Null when it isn't one of ours.
export const scanIdOfCheckRun = (externalId: string | null | undefined): string | null => {
  const scanId = z.string().uuid().safeParse(externalId);
  return scanId.success ? scanId.data : null;
};

// Null for a scan of anything but a pull request.
export const pullRequestScanMetadataOf = (
  scan: Pick<Scan, "trigger" | "metadata"> | null
): TGitHubPullRequestScanMetadata | null => {
  if (scan?.trigger !== SecretScanningScanTrigger.PullRequest) return null;

  const metadata = GitHubPullRequestScanMetadataSchema.safeParse(scan.metadata);
  return metadata.success ? metadata.data : null;
};

export const initialPullRequestScanMetadata = (
  payload: TGitHubPullRequestScanPayload
): TGitHubPullRequestScanMetadata => ({
  pullRequestNumber: payload.pullRequest.number,
  baseSha: payload.pullRequest.baseSha,
  headSha: payload.pullRequest.headSha,
  checkRunId: payload.checkRunId
});

// How much of a pull request its check covered. Neither a skipped merge commit (the data source's setting) nor a commit
// an earlier check scanned is a gap; only GitHub's API limits leave one.
const coverageOf = ({
  scannedCommitCount,
  totalCommitCount,
  skippedMergeCommitCount = 0,
  covered,
  oversizedFiles,
  truncatedCommitShas
}: TGitHubRealtimeScanDetails) => {
  const listedCommitCount = scannedCommitCount + skippedMergeCommitCount + (covered?.commitShas.length ?? 0);
  const hasUnlistedCommits = listedCommitCount < totalCommitCount;

  return {
    listedCommitCount,
    hasUnlistedCommits,
    isComplete: !hasUnlistedCommits && !truncatedCommitShas.length && !oversizedFiles.length
  };
};

// A secret is a finding, however many places of the pull request it was found in.
const countSecrets = (locations: { id: string }[]) => new Set(locations.map(({ id }) => id)).size;

// What a finished scan means for the pull request. Only a finding triaged with one of the skip actions stops counting: a
// resolved one is back in the pull request's commits. A gap in coverage makes a check neutral rather than passed.
export const judgePullRequestScan = <T extends Pick<TScannedLocation, "id" | "status">>({
  findings,
  details
}: {
  findings: T[];
  details: TGitHubRealtimeScanDetails;
}) => {
  const coverage = coverageOf(details);
  const failingFindings = findings.filter(({ status }) => !isPullRequestCheckSkipStatus(status));
  const secretCount = countSecrets(failingFindings);
  const conclusionWithoutFindings = coverage.isComplete ? ("success" as const) : ("neutral" as const);

  return {
    conclusion: failingFindings.length ? ("failure" as const) : conclusionWithoutFindings,
    failingFindings,
    secretCount,
    skippedSecretCount: countSecrets(findings) - secretCount,
    coverage,
    isSkipOffered: failingFindings.length > 0
  };
};

// A later check skips this one's commits only if it covered all of them, so completeness is saved with the settings.
// The scan's finding IDs are kept so a skip from the check run can triage exactly the findings it failed on.
export const completedPullRequestScanMetadata = (
  metadata: TGitHubPullRequestScanMetadata,
  { findings, details }: { findings: TScannedLocation[]; details?: TGitHubRealtimeScanDetails }
): TGitHubPullRequestScanMetadata => ({
  ...metadata,
  findingIds: [...new Set(findings.map(({ id }) => id))],
  ...(details?.scanSettingsDigest && {
    scanSettingsDigest: details.scanSettingsDigest,
    fingerprints: findings.map(({ fingerprint }) => fingerprint),
    isComplete: coverageOf(details).isComplete
  })
});

// A check builds only on a completed check of the same pull request that scanned every commit it listed. A check saved
// before it recorded the locations it matched isn't built on.
export const toPreviousPullRequestScan = (
  scan: Scan | null,
  { resourceId, pullRequestNumber }: { resourceId: string; pullRequestNumber: number }
): TPreviousPullRequestScan | undefined => {
  const metadata = pullRequestScanMetadataOf(scan);

  if (
    !scan ||
    !metadata ||
    scan.resourceId !== resourceId ||
    scan.status !== SecretScanningScanStatus.Completed ||
    metadata.pullRequestNumber !== pullRequestNumber ||
    !metadata.isComplete ||
    !metadata.scanSettingsDigest ||
    !metadata.fingerprints
  ) {
    return undefined;
  }

  return {
    baseSha: metadata.baseSha,
    headSha: metadata.headSha,
    scanSettingsDigest: metadata.scanSettingsDigest,
    fingerprints: metadata.fingerprints
  };
};

// Null when the scanner's version is unknown, since results from another version can't be reused.
export const digestScanSettings = ({
  scannerVersion,
  skipMergeCommits,
  config
}: {
  scannerVersion: string | null;
  skipMergeCommits: boolean;
  config: string | null;
}): string | null => {
  if (!scannerVersion) return null;

  return crypto.nativeCrypto
    .createHash("sha256")
    .update(JSON.stringify({ scannerVersion, skipMergeCommits, config }))
    .digest("hex");
};

// The previous check scanned its commits the same way, so the ones it listed don't need scanning again.
export const canReusePreviousScan = (
  previousScan: TPreviousPullRequestScan | undefined,
  scanSettingsDigest: string | null
): previousScan is TPreviousPullRequestScan =>
  Boolean(scanSettingsDigest) && previousScan?.scanSettingsDigest === scanSettingsDigest;

// Which of a pull request's commits a check scans, leaving out the ones its previous check listed. `previousCommitShas`
// is null when there is no check to build on, or its commits can't be listed.
export const planPullRequestScan = <T extends { sha: string; isMergeCommit: boolean }>({
  listedCommits,
  skipMergeCommits,
  previousScan,
  previousCommitShas
}: {
  listedCommits: T[];
  skipMergeCommits: boolean;
  previousScan?: TPreviousPullRequestScan;
  previousCommitShas: ReadonlySet<string> | null;
}): { commits: T[]; skippedMergeCommitCount: number; covered: TGitHubRealtimeScanDetails["covered"] } => {
  const commitsToScan = skipMergeCommits ? listedCommits.filter(({ isMergeCommit }) => !isMergeCommit) : listedCommits;
  const skippedMergeCommitCount = listedCommits.length - commitsToScan.length;

  if (!previousScan || !previousCommitShas) {
    return { commits: commitsToScan, skippedMergeCommitCount, covered: undefined };
  }

  const coveredCommitShas = new Set(
    commitsToScan.filter(({ sha }) => previousCommitShas.has(sha)).map(({ sha }) => sha)
  );

  return {
    commits: commitsToScan.filter(({ sha }) => !previousCommitShas.has(sha)),
    skippedMergeCommitCount,
    covered: {
      commitShas: [...coveredCommitShas],
      fingerprints: previousScan.fingerprints.filter((fingerprint) => coveredCommitShas.has(commitShaOf(fingerprint)))
    }
  };
};

export const pullRequestSkipComment = ({
  status,
  senderLogin,
  repositoryFullName,
  pullRequestNumber
}: {
  status: TPullRequestCheckSkipStatus;
  senderLogin: string;
  repositoryFullName: string;
  pullRequestNumber: number;
}): string =>
  `${
    status === SecretScanningFindingStatus.FalsePositive ? "Marked as a false positive" : "Ignored"
  } from GitHub by @${senderLogin} on pull request ${repositoryFullName}#${pullRequestNumber}.`;
