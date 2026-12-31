import { logger } from "@app/lib/logger";

import { replaceNonChangesWithNewlines, toPatchScanMatch, TPatchCommit } from "../../models/patch";
import { TGitHubOversizedFile } from "../../models/providers/github/github-secret-scanning-types";
import { TScanMatch } from "../../models/scan-match";
import { TScannerClient } from "../../services/dependencies";
import { COMMIT_MAX_LISTED_FILES, MISSING_PATCH_MAX_FILE_BYTES } from "./constants";
import { splitRepositoryFullName, TGitHubOctokit } from "./installation-octokit";

const COMMIT_FILES_PER_PAGE = 100;
// Files are scanned in batches as they are fetched, so a large scan never holds every patch in memory at once.
const SCAN_BATCH_MAX_FILES = 50;

type TFileToScan = { commit: TPatchCommit; filename: string; patch: string };

class MissingPatchFileTooLargeError extends Error {}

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

const getFileContent = async (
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

// GitHub leaves out the patch of a diff too large to show, so its added lines are diffed here from the file's contents.
const buildMissingPatch = async (
  octokit: TGitHubOctokit,
  scannerClient: TScannerClient,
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
  const after = await getFileContent(octokit, { owner, repo, path: file.filename, ref: commitSha });

  const before =
    file.status === "added" || !parentSha
      ? Buffer.alloc(0)
      : await getFileContent(octokit, {
          owner,
          repo,
          path: file.previous_filename ?? file.filename,
          ref: parentSha
        });

  return scannerClient.buildPatch({ before, after });
};

const scanFiles = async (
  scannerClient: TScannerClient,
  { files, resourceName, configPath }: { files: TFileToScan[]; resourceName: string; configPath?: string }
): Promise<TScanMatch[]> => {
  const matches = await scannerClient.scanContents(
    files,
    ({ patch }) => replaceNonChangesWithNewlines(patch),
    configPath
  );

  return matches.map(({ item: { commit, filename, patch }, match }) =>
    toPatchScanMatch({
      match,
      patch,
      commit,
      filename,
      linkTo: (startLine) => `https://github.com/${resourceName}/blob/${commit.sha}/${filename}#L${startLine}`
    })
  );
};

/**
 * The files GitHub's API limits keep out of a scan are skipped and returned, so a pull request check can report them:
 * the files past the ones GitHub lists for a commit, and a file whose patch GitHub left out that is too large to fetch.
 * Retrying never changes either. A file whose contents couldn't be read might be readable on a retry, so a pull request
 * check passes `failOnUnreadableFiles` to fail rather than pass without it; a push scan scans what it can.
 */
export const scanCommits = async ({
  octokit,
  scannerClient,
  repositoryFullName,
  resourceName,
  commits,
  configPath,
  failOnUnreadableFiles,
  skipMergeCommits
}: {
  octokit: TGitHubOctokit;
  scannerClient: TScannerClient;
  repositoryFullName: string;
  resourceName: string;
  commits: TPatchCommit[];
  configPath?: string;
  failOnUnreadableFiles?: boolean;
  skipMergeCommits?: boolean;
}): Promise<{
  findings: TScanMatch[];
  oversizedFiles: TGitHubOversizedFile[];
  truncatedCommitShas: string[];
  skippedMergeCommitShas: string[];
}> => {
  const { owner, repo } = splitRepositoryFullName(repositoryFullName);

  const filesToScan: TFileToScan[] = [];
  const findings: TScanMatch[] = [];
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
          patch = await buildMissingPatch(octokit, scannerClient, {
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
          findings.push(
            // eslint-disable-next-line no-await-in-loop
            ...(await scanFiles(scannerClient, { files: filesToScan.splice(0), resourceName, configPath }))
          );
        }
      }
    }
  }

  findings.push(...(await scanFiles(scannerClient, { files: filesToScan, resourceName, configPath })));

  return { findings, oversizedFiles, truncatedCommitShas, skippedMergeCommitShas };
};
