import { Repository } from "@octokit/webhooks-types";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { ProbotOctokit } from "probot";
import { z } from "zod";

import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { TSecretScanningV2DALFactory } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-dal";
import {
  SecretScanningDataSource,
  SecretScanningFindingSeverity,
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanTrigger
} from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-enums";
import {
  convertPatchLineToFileLineNumber,
  getScannerVersion,
  replaceNonChangesWithNewlines,
  toFindingDetails
} from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-fns";
import { GitRepositoryScanFindingDetailsSchema } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-schemas";
import {
  TFindingsPayload,
  TQueueSecretScanningResourceDiffScan,
  TSecretScanningRealtimeScanFindings,
  TSecretScanningFactoryProcessEvent,
  TSecretScanningScanReport
} from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-types";
import {
  execFileBounded,
  GIT_PROCESS_ENV,
  SecretScanningExecPhase
} from "@app/ee/services/secret-scanning/secret-scanning-exec";
import { scanContentsAndGetFindings } from "@app/ee/services/secret-scanning/secret-scanning-queue/secret-scanning-fns";
import { SecretMatch } from "@app/ee/services/secret-scanning/secret-scanning-queue/secret-scanning-queue-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto";
import { chunkArray } from "@app/lib/fn/array";
import { logger } from "@app/lib/logger";

import { GitHubPullRequestEvent } from "./github-secret-scanning-enums";
import { GitHubPullRequestScanMetadataSchema } from "./github-secret-scanning-schemas";
import {
  TGitHubOversizedFile,
  TGitHubPullRequestScanMetadata,
  TGitHubPullRequestScanPayload,
  TQueueGitHubPullRequestEvent
} from "./github-secret-scanning-types";

export const GITHUB_PULL_REQUEST_CHECK_NAME = "Infisical Secret Scanning";

const COMPARE_COMMITS_PER_PAGE = 100;
const COMPARE_COMMITS_MAX_PAGES = 20;
const COMMIT_FILES_PER_PAGE = 100;
// GitHub lists at most 3,000 of a commit's files, across pages.
const COMMIT_MAX_LISTED_FILES = 3000;
// A file whose patch GitHub leaves out is fetched whole to rebuild it, so its size is capped.
const MISSING_PATCH_MAX_FILE_BYTES = 10 * 1024 * 1024;
const MISSING_PATCH_MAX_FILE_MB = MISSING_PATCH_MAX_FILE_BYTES / 1024 / 1024;
const CHECK_RUN_MAX_LISTED_OVERSIZED_FILES = 10;
// Files are scanned in batches as they are fetched, so a large scan never holds every patch in memory at once.
const SCAN_BATCH_MAX_FILES = 50;
// GitHub rejects a check run update carrying more than 50 annotations; more are sent as further updates.
const CHECK_RUN_ANNOTATIONS_PER_REQUEST = 50;
const CHECK_RUN_MAX_ANNOTATIONS = 500;
const CHECK_RUN_MAX_SUMMARY_FINDINGS = 50;
// GitHub rejects a check run update whose summary is longer than this, which would leave the check running.
const CHECK_RUN_MAX_SUMMARY_LENGTH = 65_535;

type TGitHubOctokit = InstanceType<typeof ProbotOctokit>;

type TGitHubCommitToScan = {
  sha: string;
  authorName: string;
  authorEmail: string;
  date: string;
  message: string;
};

type TGitHubFileToScan = { commit: TGitHubCommitToScan; filename: string; patch: string };

type TPullRequestCheckRunTarget = {
  installationId: string;
  repositoryFullName: string;
  checkRunId: number;
  instanceConfigService: TInstanceConfigService;
};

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

export const isPullRequestCheckSkipStatus = (
  status: string | null | undefined
): status is TPullRequestCheckSkipStatus =>
  Boolean(status) && Object.keys(PULL_REQUEST_CHECK_SKIP_ACTIONS).includes(status as string);

type TCheckRunFinding = Pick<TFindingsPayload[number], "details" | "rule">;

export type TPullRequestCheckRunResult = {
  conclusion: "success" | "failure" | "neutral" | "cancelled" | "timed_out";
  title: string;
  summary: string;
  findings?: TCheckRunFinding[];
  oversizedFiles?: TGitHubOversizedFile[];
  offerSkipActions?: boolean;
};

export const getGitHubRadarInstallationOctokit = async (
  installationId: string,
  instanceConfigService: TInstanceConfigService
) => {
  const { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID, INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY } =
    await instanceConfigService.getOverridableEnv();

  return new ProbotOctokit({
    auth: {
      appId: INF_APP_CONNECTION_GITHUB_RADAR_APP_ID,
      privateKey: INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY,
      installationId
    }
  });
};

const splitRepositoryFullName = (repositoryFullName: string) => {
  const [owner, repo] = repositoryFullName.split("/");
  return { owner, repo };
};

export const isGitHubPullRequestScanPayload = (
  payload: TQueueSecretScanningResourceDiffScan["payload"]
): payload is TGitHubPullRequestScanPayload => "pullRequest" in payload && "checkRunId" in payload;

// A commit's files are paginated; one response alone holds only the first page of them.
const listCommitFiles = async (
  octokit: TGitHubOctokit,
  { owner, repo, sha, skipMergeCommits }: { owner: string; repo: string; sha: string; skipMergeCommits?: boolean }
) => {
  const files: NonNullable<Awaited<ReturnType<TGitHubOctokit["repos"]["getCommit"]>>["data"]["files"]> = [];
  let parentSha: string | null = null;

  for (let page = 1; files.length < COMMIT_MAX_LISTED_FILES; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { data } = await octokit.repos.getCommit({ owner, repo, ref: sha, per_page: COMMIT_FILES_PER_PAGE, page });
    const pageFiles = data.files ?? [];

    if (page === 1) {
      // A push payload doesn't say which commits are merges, so the first page is the earliest a skip can be decided.
      if (skipMergeCommits && (data.parents?.length ?? 0) > 1) {
        return { files: [], parentSha: null, isComplete: true, isSkippedMergeCommit: true };
      }

      // GitHub diffs a merge commit's files against its first parent.
      parentSha = data.parents?.length ? data.parents[0].sha : null;
    }

    files.push(...pageFiles);

    if (pageFiles.length < COMMIT_FILES_PER_PAGE) break;
  }

  return { files, parentSha, isComplete: files.length < COMMIT_MAX_LISTED_FILES, isSkippedMergeCommit: false };
};

class MissingPatchFileTooLargeError extends Error {}

const getGitHubFileContent = async (
  octokit: TGitHubOctokit,
  { owner, repo, path, ref }: { owner: string; repo: string; path: string; ref: string }
) => {
  const { data } = await octokit.repos.getContent({ owner, repo, path, ref });

  if (Array.isArray(data) || data.type !== "file") {
    throw new Error(`Expected a file at ${path} [ref=${ref}], got ${Array.isArray(data) ? "a directory" : data.type}`);
  }

  if (data.size > MISSING_PATCH_MAX_FILE_BYTES) throw new MissingPatchFileTooLargeError();

  // The contents API leaves out the content of a file over 1 MB; the blob API returns it.
  if ("content" in data && data.content && data.encoding === "base64") return Buffer.from(data.content, "base64");

  const { data: blob } = await octokit.git.getBlob({ owner, repo, file_sha: data.sha });

  return Buffer.from(blob.content, "base64");
};

// Builds the patch GitHub would have sent: a unified diff starting at its first hunk. Context lines are left out, as
// only added lines are scanned.
const buildPatchFromContents = async (before: Buffer, after: Buffer) => {
  const tempFolder = await mkdtemp(join(tmpdir(), "infisical-patch-"));

  try {
    const beforePath = join(tempFolder, "before");
    const afterPath = join(tempFolder, "after");
    const patchPath = join(tempFolder, "patch.diff");

    await Promise.all([writeFile(beforePath, before), writeFile(afterPath, after)]);

    // Exits 1 when the files differ. The diff goes to a file because the process output that is kept is size capped.
    await execFileBounded(
      "git",
      [
        "diff",
        "--no-index",
        "--no-color",
        "--no-ext-diff",
        "--text",
        "--unified=0",
        `--output=${patchPath}`,
        beforePath,
        afterPath
      ],
      {
        phase: SecretScanningExecPhase.Scan,
        timeoutMs: getConfig().SECRET_SCANNING_SCAN_TIMEOUT,
        env: GIT_PROCESS_ENV,
        successExitCodes: [0, 1]
      }
    );

    const diff = await readFile(patchPath, "utf8");
    const firstHunkIndex = diff.indexOf("\n@@");

    return firstHunkIndex === -1 ? "" : diff.slice(firstHunkIndex + 1);
  } finally {
    await rm(tempFolder, { recursive: true, force: true });
  }
};

// GitHub leaves out the patch of a diff too large to show, so its added lines are diffed here from the file's contents.
const buildMissingGitHubPatch = async (
  octokit: TGitHubOctokit,
  {
    owner,
    repo,
    commitSha,
    parentSha,
    file
  }: {
    owner: string;
    repo: string;
    commitSha: string;
    parentSha: string | null;
    file: { status: string; filename: string; previous_filename?: string };
  }
) => {
  const after = await getGitHubFileContent(octokit, { owner, repo, path: file.filename, ref: commitSha });

  const before =
    file.status === "added" || !parentSha
      ? Buffer.alloc(0)
      : await getGitHubFileContent(octokit, {
          owner,
          repo,
          path: file.previous_filename ?? file.filename,
          ref: parentSha
        });

  return buildPatchFromContents(before, after);
};

const scanGitHubFilesAndGetFindings = async (
  files: TGitHubFileToScan[],
  resourceName: string,
  configPath?: string
): Promise<TFindingsPayload> => {
  const findings = await scanContentsAndGetFindings(
    files,
    ({ patch }) => replaceNonChangesWithNewlines(patch),
    configPath
  );

  const allFindings: SecretMatch[] = findings.map(({ item: { commit, filename, patch }, finding }) => {
    const startLine = convertPatchLineToFileLineNumber(patch, finding.StartLine);
    const endLine =
      finding.StartLine === finding.EndLine ? startLine : convertPatchLineToFileLineNumber(patch, finding.EndLine);

    return {
      ...finding,
      StartLine: startLine,
      EndLine: endLine,
      File: filename,
      Commit: commit.sha,
      Author: commit.authorName,
      Email: commit.authorEmail,
      Message: commit.message,
      Fingerprint: `${commit.sha}:${filename}:${finding.RuleID}:${startLine}:${finding.StartColumn}`,
      Date: commit.date,
      Attributes: {
        ...finding.Attributes,
        url: `https://github.com/${resourceName}/blob/${commit.sha}/${filename}#L${startLine}`
      }
    };
  });

  return allFindings.map((finding) => ({
    details: toFindingDetails(finding),
    fingerprint: finding.Fingerprint,
    severity: SecretScanningFindingSeverity.High,
    rule: finding.RuleID,
    secretValue: finding.Secret
  }));
};

/**
 * The files GitHub's API limits keep out of a scan are skipped and returned, so a pull request check can report them:
 * the files past the ones GitHub lists for a commit, and a file whose patch GitHub left out that is too large to fetch.
 * Retrying never changes either. A file whose contents couldn't be read might be readable on a retry, so a pull request
 * check passes `failOnUnreadableFiles` to fail rather than pass without it; a push scan scans what it can.
 */
export const scanGitHubCommitsAndGetFindings = async ({
  octokit,
  repositoryFullName,
  resourceName,
  commits,
  configPath,
  failOnUnreadableFiles,
  skipMergeCommits
}: {
  octokit: TGitHubOctokit;
  repositoryFullName: string;
  resourceName: string;
  commits: TGitHubCommitToScan[];
  configPath?: string;
  failOnUnreadableFiles?: boolean;
  skipMergeCommits?: boolean;
}): Promise<{
  findings: TFindingsPayload;
  oversizedFiles: TGitHubOversizedFile[];
  truncatedCommitShas: string[];
  skippedMergeCommitShas: string[];
}> => {
  const { owner, repo } = splitRepositoryFullName(repositoryFullName);

  const filesToScan: TGitHubFileToScan[] = [];
  const findings: TFindingsPayload = [];
  const oversizedFiles: TGitHubOversizedFile[] = [];
  const truncatedCommitShas: string[] = [];
  const skippedMergeCommitShas: string[] = [];

  for (const commit of commits) {
    // eslint-disable-next-line no-await-in-loop
    const { files, parentSha, isComplete, isSkippedMergeCommit } = await listCommitFiles(octokit, {
      owner,
      repo,
      sha: commit.sha,
      skipMergeCommits
    });

    if (isSkippedMergeCommit) skippedMergeCommitShas.push(commit.sha);

    if (!isComplete) {
      truncatedCommitShas.push(commit.sha);

      logger.warn(
        `secretScanningV2DiffScan: GitHub - commit files truncated, scanning the first ${files.length} [repository=${repositoryFullName}] [commit=${commit.sha}]`
      );
    }

    for (const file of files) {
      // A renamed, copied or changed file's patch can add lines too; a removed file's adds none.
      // eslint-disable-next-line no-continue
      if (file.status === "removed") continue;

      let { patch } = file;

      // A binary file has no patch either, but adds no lines.
      if (!patch && file.additions > 0) {
        try {
          // eslint-disable-next-line no-await-in-loop
          patch = await buildMissingGitHubPatch(octokit, {
            owner,
            repo,
            commitSha: commit.sha,
            parentSha,
            file
          });
        } catch (error) {
          logger.warn(
            error,
            `secretScanningV2DiffScan: GitHub - file patch missing and couldn't be rebuilt [repository=${repositoryFullName}] [commit=${commit.sha}] [file=${file.filename}]`
          );

          if (error instanceof MissingPatchFileTooLargeError) {
            oversizedFiles.push({ commitSha: commit.sha, filename: file.filename });
          } else if (failOnUnreadableFiles) {
            throw new Error(
              `Commit ${commit.sha.slice(0, 7)}'s change to ${file.filename} is too large for GitHub to include, and the file's contents couldn't be read from GitHub to scan it in full.`
            );
          }
        }
      }

      if (patch) {
        filesToScan.push({ commit, filename: file.filename, patch });

        if (filesToScan.length >= SCAN_BATCH_MAX_FILES) {
          // eslint-disable-next-line no-await-in-loop
          findings.push(...(await scanGitHubFilesAndGetFindings(filesToScan.splice(0), resourceName, configPath)));
        }
      }
    }
  }

  findings.push(...(await scanGitHubFilesAndGetFindings(filesToScan, resourceName, configPath)));

  return { findings, oversizedFiles, truncatedCommitShas, skippedMergeCommitShas };
};

// Compares against the exact head the check was created for, so commits pushed after it are left to their own check.
const listPullRequestCommits = async (
  octokit: TGitHubOctokit,
  { repositoryFullName, baseSha, headSha }: { repositoryFullName: string; baseSha: string; headSha: string }
) => {
  const { owner, repo } = splitRepositoryFullName(repositoryFullName);

  const commits: (TGitHubCommitToScan & { isMergeCommit: boolean })[] = [];
  let totalCommits = 0;

  for (let page = 1; page <= COMPARE_COMMITS_MAX_PAGES; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { data } = await octokit.repos.compareCommitsWithBasehead({
      owner,
      repo,
      basehead: `${baseSha}...${headSha}`,
      per_page: COMPARE_COMMITS_PER_PAGE,
      page
    });

    totalCommits = data.total_commits;

    commits.push(
      ...data.commits.map((commit) => ({
        sha: commit.sha,
        authorName: commit.commit.author?.name ?? "",
        authorEmail: commit.commit.author?.email ?? "",
        date: commit.commit.author?.date ?? "",
        message: commit.commit.message,
        isMergeCommit: commit.parents.length > 1
      }))
    );

    if (!data.commits.length || commits.length >= totalCommits) break;
  }

  if (commits.length < totalCommits) {
    logger.warn(
      `secretScanningV2PullRequestScan: GitHub - pull request commits truncated [repository=${repositoryFullName}] [headSha=${headSha}] [scannedCommits=${commits.length}] [totalCommits=${totalCommits}]`
    );
  }

  return { commits, totalCommits };
};

/**
 * The commits the previous check listed, by repeating its own comparison. Only these count as scanned: a commit that is
 * merely reachable from the previous head may have been on the base then, and joins the pull request when its base
 * changes. Returns null when GitHub can't list all of them, such as when the previous head no longer exists, so the
 * caller scans the whole pull request instead.
 */
const listPreviousCheckCommits = async (
  octokit: TGitHubOctokit,
  { repositoryFullName, baseSha, headSha }: { repositoryFullName: string; baseSha: string; headSha: string }
) => {
  try {
    const { commits, totalCommits } = await listPullRequestCommits(octokit, { repositoryFullName, baseSha, headSha });

    return commits.length >= totalCommits ? new Set(commits.map(({ sha }) => sha)) : null;
  } catch (error) {
    // Any other failure, such as a rate limit, fails the scan like the rest of its requests would.
    const { status } = error as { status?: number };
    if (status !== 404 && status !== 422) throw error;

    logger.info(
      `secretScanningV2PullRequestScan: GitHub - can't list the previous check's commits, scanning the whole pull request [repository=${repositoryFullName}] [baseSha=${baseSha}] [headSha=${headSha}]`
    );
    return null;
  }
};

// Null when the scanner's version is unknown, since results from another version can't be reused.
const getScanSettingsDigest = async ({
  skipMergeCommits,
  configPath
}: {
  skipMergeCommits: boolean;
  configPath?: string;
}) => {
  const scannerVersion = await getScannerVersion();
  if (!scannerVersion) return null;

  return crypto.nativeCrypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        scannerVersion,
        skipMergeCommits,
        config: configPath ? await readFile(configPath, "utf8") : null
      })
    )
    .digest("hex");
};

export const scanGitHubPullRequest = async ({
  payload,
  resourceName,
  configPath,
  skipMergeCommits,
  instanceConfigService
}: {
  payload: TGitHubPullRequestScanPayload;
  resourceName: string;
  configPath?: string;
  skipMergeCommits: boolean;
  instanceConfigService: TInstanceConfigService;
}): Promise<TSecretScanningRealtimeScanFindings> => {
  const octokit = await getGitHubRadarInstallationOctokit(payload.installationId, instanceConfigService);
  const scanSettingsDigest = await getScanSettingsDigest({ skipMergeCommits, configPath });

  const { commits: listedCommits, totalCommits } = await listPullRequestCommits(octokit, {
    repositoryFullName: payload.repository.full_name,
    baseSha: payload.pullRequest.baseSha,
    headSha: payload.pullRequest.headSha
  });

  const commitsToScan = skipMergeCommits ? listedCommits.filter(({ isMergeCommit }) => !isMergeCommit) : listedCommits;

  // The previous check scanned its commits the same way, so the ones it listed don't need scanning again.
  const { previousScan } = payload;
  const previousCheckCommits =
    scanSettingsDigest && previousScan?.scanSettingsDigest === scanSettingsDigest
      ? await listPreviousCheckCommits(octokit, {
          repositoryFullName: payload.repository.full_name,
          baseSha: previousScan.baseSha,
          headSha: previousScan.headSha
        })
      : null;

  const commits = previousCheckCommits
    ? commitsToScan.filter(({ sha }) => !previousCheckCommits.has(sha))
    : commitsToScan;
  const coveredCommitShas = new Set(
    previousCheckCommits ? commitsToScan.filter(({ sha }) => previousCheckCommits.has(sha)).map(({ sha }) => sha) : []
  );
  // A fingerprint starts with the commit its location was found in.
  const covered =
    previousScan && previousCheckCommits
      ? {
          commitShas: [...coveredCommitShas],
          fingerprints: previousScan.fingerprints.filter((fingerprint) =>
            coveredCommitShas.has(fingerprint.split(":")[0])
          )
        }
      : undefined;

  const { findings, oversizedFiles, truncatedCommitShas } = await scanGitHubCommitsAndGetFindings({
    octokit,
    repositoryFullName: payload.repository.full_name,
    resourceName,
    commits,
    configPath,
    failOnUnreadableFiles: true
  });

  return {
    findings,
    details: {
      scannedCommitCount: commits.length,
      totalCommitCount: totalCommits,
      skippedMergeCommitCount: listedCommits.length - commitsToScan.length,
      covered,
      oversizedFiles,
      truncatedCommitShas,
      scanSettingsDigest: scanSettingsDigest ?? undefined
    }
  };
};

export const createPullRequestCheckRun = async ({
  installationId,
  repositoryFullName,
  headSha,
  scanId,
  detailsUrl,
  instanceConfigService
}: {
  installationId: string;
  repositoryFullName: string;
  headSha: string;
  scanId: string;
  detailsUrl?: string;
  instanceConfigService: TInstanceConfigService;
}) => {
  const octokit = await getGitHubRadarInstallationOctokit(installationId, instanceConfigService);
  const { owner, repo } = splitRepositoryFullName(repositoryFullName);

  const { data } = await octokit.checks.create({
    owner,
    repo,
    name: GITHUB_PULL_REQUEST_CHECK_NAME,
    head_sha: headSha,
    // Returned on every event for this check, which is how a re-run finds the scan it repeats.
    external_id: scanId,
    status: "queued",
    ...(detailsUrl ? { details_url: detailsUrl } : {})
  });

  return data.id;
};

// Completed on creation and named like the scan's check, so a required check doesn't block the pull request: `skipped`
// passes branch protection. Checks belong to the commit, not the pull request, and the newest run with our name is the
// one GitHub counts, so a commit a scan already reported on keeps that result. Otherwise pushing a scanned head to a fork
// and opening a pull request from it would turn a failed check into a skipped one. Returns whether it was created.
export const createSkippedPullRequestCheckRun = async ({
  installationId,
  repositoryFullName,
  headSha,
  title,
  summary,
  instanceConfigService
}: {
  installationId: string;
  repositoryFullName: string;
  headSha: string;
  title: string;
  summary: string;
  instanceConfigService: TInstanceConfigService;
}) => {
  const octokit = await getGitHubRadarInstallationOctokit(installationId, instanceConfigService);
  const { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID } = await instanceConfigService.getOverridableEnv();
  const { owner, repo } = splitRepositoryFullName(repositoryFullName);

  const { data: existing } = await octokit.checks.listForRef({
    owner,
    repo,
    ref: headSha,
    check_name: GITHUB_PULL_REQUEST_CHECK_NAME,
    app_id: Number(INF_APP_CONNECTION_GITHUB_RADAR_APP_ID),
    per_page: 1
  });

  if (existing.total_count > 0) return false;

  await octokit.checks.create({
    owner,
    repo,
    name: GITHUB_PULL_REQUEST_CHECK_NAME,
    head_sha: headSha,
    status: "completed",
    conclusion: "skipped",
    completed_at: new Date().toISOString(),
    output: { title, summary }
  });

  return true;
};

// A suite holds one App's check runs for one commit; `latest` returns only the newest run with our check's name.
export const getLatestPullRequestCheckRunExternalId = async ({
  installationId,
  repositoryFullName,
  checkSuiteId,
  instanceConfigService
}: {
  installationId: string;
  repositoryFullName: string;
  checkSuiteId: number;
  instanceConfigService: TInstanceConfigService;
}) => {
  const octokit = await getGitHubRadarInstallationOctokit(installationId, instanceConfigService);
  const { owner, repo } = splitRepositoryFullName(repositoryFullName);

  const { data } = await octokit.checks.listForSuite({
    owner,
    repo,
    check_suite_id: checkSuiteId,
    check_name: GITHUB_PULL_REQUEST_CHECK_NAME,
    filter: "latest"
  });

  return data.check_runs.length ? data.check_runs[0].external_id : null;
};

// `latest` returns only the newest of our check runs on the commit, so a re-run's replaces the one it re-ran.
const getLatestPullRequestCheckRunExternalIdForCommit = async ({
  installationId,
  repositoryFullName,
  commitSha,
  instanceConfigService
}: {
  installationId: string;
  repositoryFullName: string;
  commitSha: string;
  instanceConfigService: TInstanceConfigService;
}) => {
  const octokit = await getGitHubRadarInstallationOctokit(installationId, instanceConfigService);
  const { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID } = await instanceConfigService.getOverridableEnv();
  const { owner, repo } = splitRepositoryFullName(repositoryFullName);

  const { data } = await octokit.checks.listForRef({
    owner,
    repo,
    ref: commitSha,
    check_name: GITHUB_PULL_REQUEST_CHECK_NAME,
    app_id: Number(INF_APP_CONNECTION_GITHUB_RADAR_APP_ID),
    filter: "latest",
    per_page: 1
  });

  return data.check_runs.length ? data.check_runs[0].external_id : null;
};

export const startPullRequestCheckRun = async ({
  installationId,
  repositoryFullName,
  checkRunId,
  instanceConfigService
}: TPullRequestCheckRunTarget) => {
  const octokit = await getGitHubRadarInstallationOctokit(installationId, instanceConfigService);
  const { owner, repo } = splitRepositoryFullName(repositoryFullName);

  await octokit.checks.update({
    owner,
    repo,
    check_run_id: checkRunId,
    status: "in_progress",
    started_at: new Date().toISOString()
  });
};

const FindingLocationSchema = GitRepositoryScanFindingDetailsSchema.pick({
  file: true,
  startLine: true,
  endLine: true,
  commit: true,
  description: true,
  link: true
});

const getFindingLocations = (findings: TCheckRunFinding[]) =>
  findings.flatMap((finding) => {
    const details = FindingLocationSchema.safeParse(finding.details);
    return details.success ? [{ rule: finding.rule, ...details.data }] : [];
  });

const toCheckRunAnnotations = (findings: TCheckRunFinding[]) =>
  getFindingLocations(findings).map(({ rule, file, startLine, endLine, commit, description }) => ({
    path: file,
    start_line: startLine,
    end_line: endLine,
    annotation_level: "failure" as const,
    title: `Secret detected: ${rule}`,
    message: `${description.replace(/\.+$/, "")}. Found in commit ${commit.slice(0, 7)}.`
  }));

const toOversizedFileAnnotations = (oversizedFiles: TGitHubOversizedFile[]) =>
  oversizedFiles.map(({ commitSha, filename }) => ({
    path: filename,
    start_line: 1,
    end_line: 1,
    annotation_level: "warning" as const,
    title: "File not scanned for secrets",
    message: `This file is larger than ${MISSING_PATCH_MAX_FILE_MB} MB and its change in commit ${commitSha.slice(0, 7)} is too large for GitHub to include, so Infisical didn't scan it. Check it for secrets before merging.`
  }));

const escapeMarkdownTableCell = (value: string) => value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

// GitHub splits table cells on "|" even inside a link, so it is encoded along with the characters that end a link.
const toMarkdownUrl = (url: string) =>
  url.replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\|/g, "%7C");

const toStatusLabel = (status?: string | null) =>
  (status ?? SecretScanningFindingStatus.Unresolved)
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");

const getOversizedFilesNote = (oversizedFiles: TGitHubOversizedFile[]) => {
  if (!oversizedFiles.length) return "";

  const listed = oversizedFiles
    .slice(0, CHECK_RUN_MAX_LISTED_OVERSIZED_FILES)
    .map(({ commitSha, filename }) => `${commitSha.slice(0, 7)} ${filename.replace(/\r?\n/g, " ")}`);
  const unlistedCount = oversizedFiles.length - listed.length;

  return [
    `Infisical didn't scan ${oversizedFiles.length} file(s) larger than ${MISSING_PATCH_MAX_FILE_MB} MB whose changes are too large for GitHub to include. Check them for secrets before merging:`,
    `\`\`\`\n${listed.join("\n")}\n\`\`\``,
    unlistedCount ? `${unlistedCount} more file(s) were not scanned.` : ""
  ]
    .filter(Boolean)
    .join("\n\n");
};

export const getPullRequestScanCheckRunResult = ({
  findings: allFindings,
  scannedCommitCount,
  totalCommitCount,
  skippedMergeCommitCount = 0,
  coveredCommitCount = 0,
  oversizedFiles = [],
  truncatedCommitShas = [],
  findingsUrl
}: {
  findings: (TCheckRunFinding & { id?: string; status?: string | null })[];
  scannedCommitCount: number;
  totalCommitCount: number;
  skippedMergeCommitCount?: number;
  coveredCommitCount?: number;
  oversizedFiles?: TGitHubOversizedFile[];
  truncatedCommitShas?: string[];
  findingsUrl?: string;
}): TPullRequestCheckRunResult => {
  const listedCommitCount = scannedCommitCount + skippedMergeCommitCount + coveredCommitCount;
  // Neither a skipped merge commit (the data source's setting) nor one an earlier check scanned is a limit, so neither
  // makes the check neutral.
  const mergeCommitNote = skippedMergeCommitCount
    ? `Skipped ${skippedMergeCommitCount} merge commit(s), as this data source is set not to scan merge commits.`
    : "";
  const skippedCommitsNote = [
    coveredCommitCount
      ? `${coveredCommitCount} commit(s) were scanned by an earlier check of this pull request, and their findings are included here.`
      : "",
    mergeCommitNote
  ]
    .filter(Boolean)
    .join("\n\n");
  const truncationNote = [
    listedCommitCount < totalCommitCount
      ? `This pull request has ${totalCommitCount} commits, and GitHub lists only the first ${listedCommitCount}, so later commits were not scanned.`
      : "",
    truncatedCommitShas.length
      ? `${truncatedCommitShas.length} commit(s) change more than ${COMMIT_MAX_LISTED_FILES.toLocaleString("en-US")} files, more than GitHub lists. Infisical scanned the first ${COMMIT_MAX_LISTED_FILES.toLocaleString("en-US")} files of each: ${truncatedCommitShas.map((sha) => sha.slice(0, 7)).join(", ")}.`
      : "",
    getOversizedFilesNote(oversizedFiles)
  ]
    .filter(Boolean)
    .join("\n\n");
  const truncationAlert = truncationNote
    ? `> [!WARNING]\n${truncationNote
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n")}`
    : "";

  // Each row is a location, so a secret found in several places of the pull request counts once.
  const countSecrets = (rows: typeof allFindings) => new Set(rows.map(({ id }, index) => id ?? index)).size;

  const findings = allFindings.filter((finding) => !isPullRequestCheckSkipStatus(finding.status));
  const secretCount = countSecrets(findings);
  const skippedCount = countSecrets(allFindings) - secretCount;

  if (!findings.length && skippedCount) {
    return {
      conclusion: truncationNote ? "neutral" : "success",
      title: `${skippedCount} secret(s) skipped`,
      summary: [
        `Found ${skippedCount} secret(s) in the commits of this pull request, all marked as false positives or ignored in Infisical.`,
        skippedCommitsNote,
        truncationAlert
      ]
        .filter(Boolean)
        .join("\n\n"),
      oversizedFiles
    };
  }

  if (!findings.length) {
    if (truncationNote) {
      return {
        conclusion: "neutral",
        title: oversizedFiles.length
          ? `No secrets found, ${oversizedFiles.length} file(s) not scanned`
          : "Scan incomplete",
        summary: ["No secrets found in the scanned commits.", skippedCommitsNote, truncationAlert]
          .filter(Boolean)
          .join("\n\n"),
        oversizedFiles
      };
    }

    return {
      conclusion: "success",
      title: "No secrets found",
      summary: [
        coveredCommitCount
          ? `Checked ${scannedCommitCount + coveredCommitCount} commit(s) in this pull request: ${scannedCommitCount} scanned now, ${coveredCommitCount} by an earlier check. No secrets found.`
          : `Scanned ${scannedCommitCount} commit(s) in this pull request. No secrets found.`,
        mergeCommitNote
      ]
        .filter(Boolean)
        .join("\n\n")
    };
  }

  const intro = [
    `Found ${secretCount} secret(s) in the commits of this pull request. Rotate each secret, then remove it from the pull request's history.`,
    "If the findings are false positives or safe to ignore, use Skip: False positive or Skip: Ignore above to mark them in Infisical and re-run this check. To stop a value from being reported anywhere, add it to the allowlist in your Infisical secret scanning configuration.",
    skippedCount ? `${skippedCount} more secret(s) were marked as false positives or ignored in Infisical.` : "",
    skippedCommitsNote,
    truncationAlert
  ]
    .filter(Boolean)
    .join("\n\n");

  const tableHeader = ["| Infisical ID | Status | Secret | Commit | File | |", "| --- | --- | --- | --- | --- | --- |"];
  const getShownNote = (shownCount: number) => `Showing ${shownCount} of ${findings.length} findings.`;
  // Reserves room for the note at its longest, since the shown count never has more digits than the total.
  let remainingLength =
    CHECK_RUN_MAX_SUMMARY_LENGTH - [intro, tableHeader.join("\n"), getShownNote(findings.length)].join("\n\n").length;

  const toRows = (withLinks: boolean) =>
    findings.slice(0, CHECK_RUN_MAX_SUMMARY_FINDINGS).flatMap((finding) => {
      const details = FindingLocationSchema.safeParse(finding.details);
      if (!details.success) return [];

      const { file, startLine, commit, link } = details.data;
      const shortId = finding.id ? finding.id.slice(0, 8) : "";

      const cells = [
        withLinks && shortId && findingsUrl ? `[${shortId}](${toMarkdownUrl(findingsUrl)})` : shortId,
        toStatusLabel(finding.status),
        escapeMarkdownTableCell(finding.rule),
        commit.slice(0, 7),
        escapeMarkdownTableCell(`${file}:${startLine}`),
        withLinks && link ? `[View secret](${toMarkdownUrl(link)})` : ""
      ];

      return [`\n| ${cells.join(" | ")} |`];
    });

  // Listing every finding matters more than the links, so all rows lose their links before any row is left out.
  const linkedRows = toRows(true);
  const candidateRows = linkedRows.join("").length <= remainingLength ? linkedRows : toRows(false);

  const rows: string[] = [];
  for (const row of candidateRows) {
    if (row.length > remainingLength) break;
    rows.push(row);
    remainingLength -= row.length;
  }

  const summary = [
    intro,
    tableHeader.join("\n") + rows.join(""),
    rows.length < findings.length ? getShownNote(rows.length) : ""
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    conclusion: "failure",
    title: `${secretCount} secret(s) found`,
    summary,
    findings,
    oversizedFiles,
    offerSkipActions: true
  };
};

// A scan that could not finish fails the check rather than passing it, so an outage never lets a secret through.
export const getPullRequestScanFailedCheckRunResult = (
  reason: string,
  conclusion: "failure" | "timed_out" = "failure"
): TPullRequestCheckRunResult => ({
  conclusion,
  title: "Scan failed",
  summary: `Infisical could not scan this pull request: ${reason} Re-run this check to try again.`
});

export const PULL_REQUEST_SCAN_CANCELLED_CHECK_RUN_RESULT: TPullRequestCheckRunResult = {
  conclusion: "cancelled",
  title: "Scan cancelled",
  summary:
    "This repository is no longer part of an Infisical secret scanning data source, so the pull request was not scanned."
};

export const completePullRequestCheckRun = async ({
  installationId,
  repositoryFullName,
  checkRunId,
  result,
  instanceConfigService
}: TPullRequestCheckRunTarget & { result: TPullRequestCheckRunResult }) => {
  const octokit = await getGitHubRadarInstallationOctokit(installationId, instanceConfigService);
  const { owner, repo } = splitRepositoryFullName(repositoryFullName);

  const findingAnnotations = toCheckRunAnnotations((result.findings ?? []).slice(0, CHECK_RUN_MAX_ANNOTATIONS));
  const annotations = [
    ...findingAnnotations,
    ...toOversizedFileAnnotations(
      (result.oversizedFiles ?? []).slice(0, CHECK_RUN_MAX_ANNOTATIONS - findingAnnotations.length)
    )
  ];
  const [firstBatch = [], ...remainingBatches] = chunkArray(annotations, CHECK_RUN_ANNOTATIONS_PER_REQUEST);

  await octokit.checks.update({
    owner,
    repo,
    check_run_id: checkRunId,
    status: "completed",
    conclusion: result.conclusion,
    completed_at: new Date().toISOString(),
    output: { title: result.title, summary: result.summary, annotations: firstBatch },
    ...(result.offerSkipActions
      ? {
          actions: Object.entries(PULL_REQUEST_CHECK_SKIP_ACTIONS).map(([identifier, action]) => ({
            identifier,
            label: action.label,
            description: action.description
          }))
        }
      : {})
  });

  // Annotations sent in later updates are appended to the ones already on the check run.
  for (const batch of remainingBatches) {
    // eslint-disable-next-line no-await-in-loop
    await octokit.checks.update({
      owner,
      repo,
      check_run_id: checkRunId,
      output: { title: result.title, summary: result.summary, annotations: batch }
    });
  }
};

// The scan's outcome is already saved, so a check run that cannot be updated is logged rather than failing the scan.
export const tryCompletePullRequestCheckRun = async (
  params: TPullRequestCheckRunTarget & { result: TPullRequestCheckRunResult }
) => {
  try {
    await completePullRequestCheckRun(params);
  } catch (error) {
    logger.error(
      error,
      `secretScanningV2PullRequestScan: GitHub - failed to complete check run [repository=${params.repositoryFullName}] [checkRunId=${params.checkRunId}] [conclusion=${params.result.conclusion}]`
    );
  }
};

export const getPullRequestScanMetadata = (payload: TGitHubPullRequestScanPayload): TGitHubPullRequestScanMetadata => ({
  pullRequestNumber: payload.pullRequest.number,
  baseSha: payload.pullRequest.baseSha,
  headSha: payload.pullRequest.headSha,
  checkRunId: payload.checkRunId
});

// The scan's finding IDs are kept so a skip from the check run can triage exactly the findings it failed on.
export const createPullRequestScanReport = ({
  installationId,
  repositoryFullName,
  metadata,
  findingsUrl,
  instanceConfigService
}: {
  installationId: string;
  repositoryFullName: string;
  metadata: TGitHubPullRequestScanMetadata;
  findingsUrl?: string;
  instanceConfigService: TInstanceConfigService;
}): TSecretScanningScanReport => {
  const target = { installationId, repositoryFullName, checkRunId: metadata.checkRunId, instanceConfigService };

  return {
    start: async () => {
      try {
        await startPullRequestCheckRun(target);
      } catch (error) {
        logger.warn(
          error,
          `secretScanningV2PullRequestScan: GitHub - failed to mark check run in progress [repository=${repositoryFullName}] [checkRunId=${metadata.checkRunId}]`
        );
      }
    },
    getCompletedScanMetadata: ({ findings, details }) =>
      ({
        ...metadata,
        findingIds: [...new Set(findings.map((finding) => finding.id))],
        ...(details?.scanSettingsDigest && {
          scanSettingsDigest: details.scanSettingsDigest,
          fingerprints: findings.map(({ fingerprint }) => fingerprint),
          // A later check skips this one's commits only if it scanned all of them in full.
          isComplete:
            !details.truncatedCommitShas.length &&
            !details.oversizedFiles.length &&
            details.scannedCommitCount +
              (details.skippedMergeCommitCount ?? 0) +
              (details.covered?.commitShas.length ?? 0) >=
              details.totalCommitCount
        })
      }) satisfies TGitHubPullRequestScanMetadata,
    // Judged on every finding in the pull request's commits, including ones an earlier push scan or check saved first.
    complete: ({ findings, details }) =>
      tryCompletePullRequestCheckRun({
        ...target,
        result: getPullRequestScanCheckRunResult({
          findings,
          scannedCommitCount: details?.scannedCommitCount ?? 0,
          totalCommitCount: details?.totalCommitCount ?? 0,
          skippedMergeCommitCount: details?.skippedMergeCommitCount,
          coveredCommitCount: details?.covered?.commitShas.length,
          oversizedFiles: details?.oversizedFiles,
          truncatedCommitShas: details?.truncatedCommitShas,
          findingsUrl
        })
      }),
    fail: ({ reason, isTimedOut }) =>
      tryCompletePullRequestCheckRun({
        ...target,
        result: getPullRequestScanFailedCheckRunResult(reason, isTimedOut ? "timed_out" : "failure")
      }),
    cancel: () => tryCompletePullRequestCheckRun({ ...target, result: PULL_REQUEST_SCAN_CANCELLED_CHECK_RUN_RESULT })
  };
};

// A check builds only on a completed check of the same pull request that scanned every commit it listed. A check saved
// before it recorded the locations it matched isn't built on.
export const findPreviousPullRequestScan = async (
  secretScanningV2DAL: Pick<TSecretScanningV2DALFactory, "scans">,
  { scanId, resourceId, pullRequestNumber }: { scanId: string; resourceId: string; pullRequestNumber: number }
): Promise<TGitHubPullRequestScanPayload["previousScan"]> => {
  if (!z.string().uuid().safeParse(scanId).success) return undefined;

  const scan = await secretScanningV2DAL.scans.findById(scanId);
  const metadata = GitHubPullRequestScanMetadataSchema.safeParse(scan?.metadata);

  if (
    !scan ||
    scan.resourceId !== resourceId ||
    scan.trigger !== SecretScanningScanTrigger.PullRequest ||
    scan.status !== SecretScanningScanStatus.Completed ||
    !metadata.success ||
    metadata.data.pullRequestNumber !== pullRequestNumber ||
    !metadata.data.isComplete ||
    !metadata.data.scanSettingsDigest ||
    !metadata.data.fingerprints
  ) {
    return undefined;
  }

  return {
    baseSha: metadata.data.baseSha,
    headSha: metadata.data.headSha,
    scanSettingsDigest: metadata.data.scanSettingsDigest,
    fingerprints: metadata.data.fingerprints
  };
};

// Runs in the secret scanning worker, so the webhook only has to enqueue the event.
export const processGitHubPullRequestEvent: TSecretScanningFactoryProcessEvent<TQueueGitHubPullRequestEvent> = async ({
  event,
  secretScanningV2DAL,
  auditLogService,
  discoverResource,
  queueReportedRealtimeScan,
  instanceConfigService
}) => {
  // Pull requests are checked only while the data source scans new commits. A repository the data source doesn't cover
  // yet is discovered the same way a push discovers it, or skipped when discovery is off. If the check run cannot be
  // created, usually because the installation has not accepted the Checks permission, there is nothing to report to
  // and nothing is scanned.
  const startPullRequestScan = async ({
    installationId,
    repository,
    pullRequest,
    isFromFork,
    expectedResourceId,
    previousCheck
  }: {
    installationId: number;
    repository: Pick<Repository, "id" | "full_name">;
    pullRequest: TGitHubPullRequestScanPayload["pullRequest"];
    isFromFork?: boolean;
    expectedResourceId?: string;
    // The check this one can build on: the scan of a re-run check, or our check on the pull request's previous head.
    previousCheck?: { scanId: string } | { headSha: string };
  }) => {
    const logDetails = `[installationId=${installationId}] [repository=${repository.full_name}] [pullRequest=${pullRequest.number}] [headSha=${pullRequest.headSha}]`;

    const dataSource = await secretScanningV2DAL.dataSources.findOne({
      externalId: String(installationId),
      type: SecretScanningDataSource.GitHub
    });

    if (!dataSource) {
      logger.error(`secretScanningV2PullRequestEvent: GitHub - Could not find data source ${logDetails}`);
      return;
    }

    if (!dataSource.isScanNewCommitsEnabled) {
      logger.info(
        `secretScanningV2PullRequestEvent: GitHub - ignoring pull request, scanning new commits is disabled ${logDetails}`
      );
      return;
    }

    const existingResource = await secretScanningV2DAL.resources.findOne({
      dataSourceId: dataSource.id,
      externalId: String(repository.id)
    });

    if (!existingResource && !dataSource.isDiscoveryEnabled) {
      logger.info(
        `secretScanningV2PullRequestEvent: GitHub - ignoring pull request from unknown repository, discovery is disabled ${logDetails}`
      );
      return;
    }

    // Anyone can open a pull request from a fork of a public repository, so scanning one would let any GitHub account
    // spend the instance's scan workers and the installation's API quota, and plant findings in the org. The commits are
    // scanned once merged, by the push scan. Nothing is discovered either.
    if (isFromFork) {
      try {
        const created = await createSkippedPullRequestCheckRun({
          installationId: String(installationId),
          repositoryFullName: repository.full_name,
          headSha: pullRequest.headSha,
          instanceConfigService,
          title: "Fork not scanned",
          summary:
            "Infisical doesn't scan pull requests from forks. Their commits are scanned after they are merged into this repository."
        });

        if (!created) {
          logger.info(
            `secretScanningV2PullRequestEvent: GitHub - fork pull request head already has a check run, leaving it ${logDetails}`
          );
        }
      } catch (error) {
        logger.warn(
          error,
          `secretScanningV2PullRequestEvent: GitHub - could not create skipped check run for fork ${logDetails}`
        );
      }
      return;
    }

    const resource =
      existingResource ??
      (await discoverResource({
        dataSource,
        resourcePayload: { name: repository.full_name, externalId: String(repository.id) },
        trigger: SecretScanningScanTrigger.PullRequest
      }));

    if (!resource) return;

    if (expectedResourceId && expectedResourceId !== resource.id) {
      logger.warn(
        `secretScanningV2PullRequestEvent: GitHub - ignoring re-run, the scan belongs to another resource ${logDetails} [expectedResourceId=${expectedResourceId}] [resourceId=${resource.id}]`
      );
      return;
    }

    const scanId = crypto.nativeCrypto.randomUUID();
    const { SITE_URL } = getConfig();
    const orgId = dataSource.connection?.orgId;
    const findingsUrl =
      SITE_URL && orgId
        ? `${SITE_URL}/organizations/${orgId}/secret-scanning/findings?resourceId=${resource.id}`
        : undefined;

    // Looked up before the check run exists, since nothing would close the check if this failed after it. Without a
    // previous check, the whole pull request is scanned.
    let previousScan: TGitHubPullRequestScanPayload["previousScan"];
    try {
      const previousScanId =
        previousCheck && "headSha" in previousCheck
          ? await getLatestPullRequestCheckRunExternalIdForCommit({
              installationId: String(installationId),
              repositoryFullName: repository.full_name,
              commitSha: previousCheck.headSha,
              instanceConfigService
            })
          : previousCheck?.scanId;

      previousScan = previousScanId
        ? await findPreviousPullRequestScan(secretScanningV2DAL, {
            scanId: previousScanId,
            resourceId: resource.id,
            pullRequestNumber: pullRequest.number
          })
        : undefined;
    } catch (error) {
      logger.warn(
        error,
        `secretScanningV2PullRequestEvent: GitHub - could not find the previous check, scanning the whole pull request ${logDetails}`
      );
    }

    let checkRunId: number;
    try {
      checkRunId = await createPullRequestCheckRun({
        installationId: String(installationId),
        repositoryFullName: repository.full_name,
        headSha: pullRequest.headSha,
        scanId,
        detailsUrl: findingsUrl,
        instanceConfigService
      });
    } catch (error) {
      logger.warn(
        error,
        `secretScanningV2PullRequestEvent: GitHub - could not create check run, skipping scan ${logDetails}`
      );
      return;
    }

    const payload: TGitHubPullRequestScanPayload = {
      installationId: String(installationId),
      repository: { id: repository.id, full_name: repository.full_name },
      pullRequest,
      checkRunId,
      findingsUrl,
      previousScan
    };

    await queueReportedRealtimeScan({
      scanId,
      dataSourceId: dataSource.id,
      dataSourceType: SecretScanningDataSource.GitHub,
      resourceId: resource.id,
      trigger: SecretScanningScanTrigger.PullRequest,
      metadata: getPullRequestScanMetadata(payload),
      payload
    });
  };

  // A re-run carries no pull request for forks, so the pull request comes from the scan the check run was created for.
  const rerunPullRequestScan = async ({
    installationId,
    repository,
    externalId,
    logDetails
  }: {
    installationId: number;
    repository: Pick<Repository, "id" | "full_name">;
    externalId: string | null;
    logDetails: string;
  }) => {
    const scanId = z.string().uuid().safeParse(externalId);

    if (!scanId.success) {
      logger.warn(`secretScanningV2CheckRunEvent: GitHub - check run has no scan ID ${logDetails}`);
      return;
    }

    // Primary: the event can arrive right after the scan completed, before a replica has its final metadata.
    const previousScan = await secretScanningV2DAL.scans.findById(scanId.data, secretScanningV2DAL.primaryNode());
    const metadata = GitHubPullRequestScanMetadataSchema.safeParse(previousScan?.metadata);

    if (!previousScan || previousScan.trigger !== SecretScanningScanTrigger.PullRequest || !metadata.success) {
      logger.info(
        `secretScanningV2CheckRunEvent: GitHub - ignoring re-run, the pull request scan no longer exists ${logDetails} [scanId=${scanId.data}]`
      );
      return;
    }

    await startPullRequestScan({
      installationId,
      repository,
      pullRequest: {
        number: metadata.data.pullRequestNumber,
        baseSha: metadata.data.baseSha,
        headSha: metadata.data.headSha
      },
      expectedResourceId: previousScan.resourceId,
      previousCheck: { scanId: previousScan.id }
    });
  };

  // "Re-run all checks" names only the suite, so the scan comes from the newest check run of ours in it.
  const rerunCheckSuite = async ({
    installationId,
    repository,
    checkSuiteId
  }: {
    installationId: number;
    repository: Pick<Repository, "id" | "full_name">;
    checkSuiteId: number;
  }) => {
    const logDetails = `[installationId=${installationId}] [repository=${repository.full_name}] [checkSuiteId=${checkSuiteId}]`;

    let externalId: string | null;
    try {
      externalId = await getLatestPullRequestCheckRunExternalId({
        installationId: String(installationId),
        repositoryFullName: repository.full_name,
        checkSuiteId,
        instanceConfigService
      });
    } catch (error) {
      logger.warn(
        error,
        `secretScanningV2CheckSuiteEvent: GitHub - could not list the suite's check runs ${logDetails}`
      );
      return;
    }

    if (!externalId) {
      logger.info(
        `secretScanningV2CheckSuiteEvent: GitHub - ignoring re-run, the suite has no pull request check ${logDetails}`
      );
      return;
    }

    await rerunPullRequestScan({ installationId, repository, externalId, logDetails });
  };

  // GitHub shows the skip buttons to anyone with write access to the repository, so the scan the check run names is
  // confirmed to belong to the installation and repository the event came from before any finding is changed. The
  // findings are then triaged as Infisical's own triage would, and the check is run again, which passes once every
  // finding in it is skipped.
  const skipPullRequestFindings = async ({
    installationId,
    repository,
    checkRunId,
    externalId,
    action,
    sender
  }: {
    installationId: number;
    repository: Pick<Repository, "id" | "full_name">;
    checkRunId: number;
    externalId: string | null;
    action: string;
    sender: { id: number; login: string };
  }) => {
    const logDetails = `[installationId=${installationId}] [repository=${repository.full_name}] [checkRunId=${checkRunId}] [action=${action}] [sender=${sender.login}]`;

    if (!isPullRequestCheckSkipStatus(action)) {
      logger.warn(`secretScanningV2CheckRunEvent: GitHub - ignoring unknown check run action ${logDetails}`);
      return;
    }

    // Primary throughout: a click right after the check completes can reach a replica that still has the scan's queued
    // metadata, with no finding IDs, or no scan at all.
    const primary = secretScanningV2DAL.primaryNode();
    const scanId = z.string().uuid().safeParse(externalId);
    const previousScan = scanId.success ? await secretScanningV2DAL.scans.findById(scanId.data, primary) : undefined;
    const metadata = GitHubPullRequestScanMetadataSchema.safeParse(previousScan?.metadata);

    if (!previousScan || previousScan.trigger !== SecretScanningScanTrigger.PullRequest || !metadata.success) {
      logger.info(
        `secretScanningV2CheckRunEvent: GitHub - ignoring skip, the pull request scan no longer exists ${logDetails}`
      );
      return;
    }

    const resource = await secretScanningV2DAL.resources.findById(previousScan.resourceId, primary);
    const dataSource = resource
      ? await secretScanningV2DAL.dataSources.findById(resource.dataSourceId, primary)
      : undefined;

    if (
      !resource ||
      !dataSource ||
      dataSource.type !== SecretScanningDataSource.GitHub ||
      dataSource.externalId !== String(installationId) ||
      resource.externalId !== String(repository.id)
    ) {
      logger.warn(
        `secretScanningV2CheckRunEvent: GitHub - ignoring skip, the scan does not belong to this repository ${logDetails} [scanId=${previousScan.id}]`
      );
      return;
    }

    const { pullRequestNumber, findingIds = [] } = metadata.data;

    const triageComment = `${
      action === SecretScanningFindingStatus.FalsePositive ? "Marked as a false positive" : "Ignored"
    } from GitHub by @${sender.login} on pull request ${repository.full_name}#${pullRequestNumber}.`;

    // The findings are locked in id order and their status read under the lock, as a scan saving locations does, so
    // the two can't deadlock on a finding and only findings still needing it are skipped.
    const findingsToSkip = findingIds.length
      ? await secretScanningV2DAL.findings.transaction(async (tx) => {
          const findings = await secretScanningV2DAL.findings.findByIdsOrLocationIdsForUpdate(
            resource.id,
            findingIds,
            tx
          );
          const toSkip = findings.filter((finding) => !isPullRequestCheckSkipStatus(finding.status));

          if (toSkip.length) {
            await secretScanningV2DAL.findings.update(
              { $in: { id: toSkip.map((finding) => finding.id) } },
              { status: action, triageComment, triagedAt: new Date(), triagedByUserId: null, resolvedAt: null },
              tx
            );
          }

          return toSkip;
        })
      : [];

    if (findingsToSkip.length) {
      const findingResources = await secretScanningV2DAL.locations.findResourcesByFindingIds(
        findingsToSkip.map((finding) => finding.id),
        primary
      );

      await Promise.all(
        findingsToSkip.map((finding) =>
          auditLogService.createAuditLog({
            projectId: dataSource.projectId,
            actor: {
              type: ActorType.PLATFORM,
              metadata: {}
            },
            event: {
              type: EventType.SECRET_SCANNING_FINDING_UPDATE,
              metadata: {
                findingId: finding.id,
                findingRule: finding.rule,
                resourceId: resource.id,
                resourceName: resource.name,
                resources: findingResources
                  .filter(({ findingId }) => findingId === finding.id)
                  .map(({ id, name }) => ({ id, name })),
                status: action,
                triageComment
              }
            }
          })
        )
      );

      logger.info(
        `secretScanningV2CheckRunEvent: GitHub - skipped pull request findings ${logDetails} [scanId=${previousScan.id}] [findings=${findingsToSkip.length}]`
      );
    }

    await startPullRequestScan({
      installationId,
      repository,
      pullRequest: {
        number: pullRequestNumber,
        baseSha: metadata.data.baseSha,
        headSha: metadata.data.headSha
      },
      expectedResourceId: resource.id,
      previousCheck: { scanId: previousScan.id }
    });
  };

  const { installationId, repository } = event;

  switch (event.event) {
    case GitHubPullRequestEvent.PullRequest:
      return startPullRequestScan({
        installationId,
        repository,
        pullRequest: event.pullRequest,
        isFromFork: event.isFromFork,
        previousCheck: event.previousHeadSha ? { headSha: event.previousHeadSha } : undefined
      });
    case GitHubPullRequestEvent.CheckRunRerequested:
      return rerunPullRequestScan({
        installationId,
        repository,
        externalId: event.externalId,
        logDetails: `[installationId=${installationId}] [repository=${repository.full_name}] [checkRunId=${event.checkRunId}]`
      });
    case GitHubPullRequestEvent.CheckSuiteRerequested:
      return rerunCheckSuite({ installationId, repository, checkSuiteId: event.checkSuiteId });
    case GitHubPullRequestEvent.CheckRunRequestedAction:
      return skipPullRequestFindings({
        installationId,
        repository,
        checkRunId: event.checkRunId,
        externalId: event.externalId,
        action: event.action,
        sender: event.sender
      });
    default:
      logger.error(
        `secretScanningV2PullRequestEvent: GitHub - unhandled event [event=${(event as { event: string }).event}]`
      );
  }
};
