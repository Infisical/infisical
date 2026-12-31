import { logger } from "@app/lib/logger";

import { TPatchCommit } from "../../models/patch";
import {
  TGitHubPullRequestScanPayload,
  TGitHubRealtimeScanDetails
} from "../../models/providers/github/github-secret-scanning-types";
import {
  canReusePreviousScan,
  digestScanSettings,
  planPullRequestScan
} from "../../models/providers/github/pull-request-check";
import { TScanMatch } from "../../models/scan-match";
import { TScannerClient, TScannerConfigFile } from "../../services/dependencies";
import { scanCommits } from "./commit-scan";
import { splitRepositoryFullName, TGitHubOctokit } from "./installation-octokit";

const COMPARE_COMMITS_PER_PAGE = 100;
const COMPARE_COMMITS_MAX_PAGES = 20;

type TCommitRange = { repositoryFullName: string; baseSha: string; headSha: string };

// Compares against the exact head the check was created for, so commits pushed after it are left to their own check.
const listPullRequestCommits = async (
  octokit: TGitHubOctokit,
  { repositoryFullName, baseSha, headSha }: TCommitRange
) => {
  const { owner, repo } = splitRepositoryFullName(repositoryFullName);

  const commits: (TPatchCommit & { isMergeCommit: boolean })[] = [];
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
const listPreviousCheckCommits = async (octokit: TGitHubOctokit, range: TCommitRange) => {
  try {
    const { commits, totalCommits } = await listPullRequestCommits(octokit, range);

    return commits.length >= totalCommits ? new Set(commits.map(({ sha }) => sha)) : null;
  } catch (error) {
    // Any other failure, such as a rate limit, fails the scan like the rest of its requests would.
    const { status } = error as { status?: number };
    if (status !== 404 && status !== 422) throw error;

    logger.info(
      `secretScanningV2PullRequestScan: GitHub - can't list the previous check's commits, scanning the whole pull request [repository=${range.repositoryFullName}] [baseSha=${range.baseSha}] [headSha=${range.headSha}]`
    );
    return null;
  }
};

export const scanPullRequest = async ({
  octokit,
  scannerClient,
  payload,
  resourceName,
  config,
  skipMergeCommits
}: {
  octokit: TGitHubOctokit;
  scannerClient: TScannerClient;
  payload: TGitHubPullRequestScanPayload;
  resourceName: string;
  config?: TScannerConfigFile;
  skipMergeCommits: boolean;
}): Promise<{ findings: TScanMatch[]; details: TGitHubRealtimeScanDetails }> => {
  const { previousScan, pullRequest } = payload;
  const repositoryFullName = payload.repository.full_name;

  const scanSettingsDigest = digestScanSettings({
    scannerVersion: await scannerClient.getVersion(),
    skipMergeCommits,
    config: config?.content ?? null
  });

  const { commits: listedCommits, totalCommits } = await listPullRequestCommits(octokit, {
    repositoryFullName,
    baseSha: pullRequest.baseSha,
    headSha: pullRequest.headSha
  });

  const previousCommitShas = canReusePreviousScan(previousScan, scanSettingsDigest)
    ? await listPreviousCheckCommits(octokit, {
        repositoryFullName,
        baseSha: previousScan.baseSha,
        headSha: previousScan.headSha
      })
    : null;

  const { commits, skippedMergeCommitCount, covered } = planPullRequestScan({
    listedCommits,
    skipMergeCommits,
    previousScan,
    previousCommitShas
  });

  const { findings, oversizedFiles, truncatedCommitShas } = await scanCommits({
    octokit,
    scannerClient,
    repositoryFullName,
    resourceName,
    commits,
    configPath: config?.path,
    failOnUnreadableFiles: true
  });

  return {
    findings,
    details: {
      scannedCommitCount: commits.length,
      totalCommitCount: totalCommits,
      skippedMergeCommitCount,
      covered,
      oversizedFiles,
      truncatedCommitShas,
      scanSettingsDigest: scanSettingsDigest ?? undefined
    }
  };
};
