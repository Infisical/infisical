import { AxiosError, AxiosRequestConfig } from "axios";

import { GitHubIacClient, TGitHubIacConnection } from "@app/domains/platform/app-connections/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { request as httpRequest } from "@app/lib/config/request";
import { BadRequestError, GatewayTimeoutError, InternalServerError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

const REQUEST_TIMEOUT_MS = 30_000;
const GITHUB_API_URL = "https://api.github.com";
const FILES_PER_PAGE = 100;
// GitHub lists at most 3,000 of a pull request's files.
const MAX_FILE_PAGES = 30;
const COMMENTS_PER_PAGE = 100;
const MAX_COMMENT_PAGES = 10;

// Where GitHub sends an archive download. Anything else in a redirect is refused, so an executor is never pointed
// at another address.
const isGitHubDownloadUrl = (location: string | undefined): location is string => {
  if (!location) return false;
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return url.protocol === "https:" && (host === "codeload.github.com" || host.endsWith(".githubusercontent.com"));
};

export type TIacCommitState = "pending" | "success" | "failure" | "error";

const describeFailure = (error: unknown, action: string) => {
  const status = (error as AxiosError)?.response?.status;
  if (status === 401 || status === 403) {
    return `GitHub refused to ${action} (${status}). Check that the Infisical IaC GitHub App is installed with access to the repository.`;
  }
  if (status === 404) {
    return `GitHub could not find what was needed to ${action}. Check the repository and branch, and that the Infisical IaC GitHub App has access to the repository.`;
  }
  return `Could not ${action} on GitHub${status ? ` (status ${status})` : ""}.`;
};

// The GitHub calls IaC makes, as one installation of the IaC GitHub App. `repository` is "owner/name", validated by
// the caller. Each call uses a token scoped to its repository, which is refused for a repository the connecting user
// could not access.
export const iacGitHubClient = (connection: TGitHubIacConnection, instanceConfigService: TInstanceConfigService) => {
  const tokens = new Map<string, Promise<string>>();
  const issueToken = async (repository: string) => {
    try {
      return await new GitHubIacClient(connection, instanceConfigService).getRepositoryToken(repository);
    } catch (error) {
      if (
        error instanceof BadRequestError ||
        error instanceof InternalServerError ||
        error instanceof GatewayTimeoutError
      ) {
        throw error;
      }
      throw new BadRequestError({
        message: `GitHub would not issue a token for ${repository}. Check that the Infisical IaC GitHub App is still installed and has access to the repository.`
      });
    }
  };
  const tokenFor = (repository: string) => {
    const key = repository.toLowerCase();
    let token = tokens.get(key);
    if (!token) {
      token = issueToken(repository);
      tokens.set(key, token);
    }
    return token;
  };

  const request = async <T>(repository: string, action: string, config: AxiosRequestConfig & { path: string }) => {
    const token = await tokenFor(repository);
    const { path, ...rest } = config;
    try {
      return await httpRequest.request<T>({
        timeout: REQUEST_TIMEOUT_MS,
        ...rest,
        url: `${GITHUB_API_URL}${path}`,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...rest.headers
        }
      });
    } catch (error) {
      throw new BadRequestError({ message: describeFailure(error, action) });
    }
  };

  const repo = (repository: string) => `/repos/${repository}`;

  return {
    getBranchHead: async (repository: string, branch: string) => {
      const { data } = await request<{ commit: { sha: string; commit: { message: string } } }>(
        repository,
        "read the branch",
        {
          method: "GET",
          path: `${repo(repository)}/branches/${encodeURIComponent(branch)}`
        }
      );
      return { commitSha: data.commit.sha, message: data.commit.commit.message };
    },

    getPullRequestHead: async (repository: string, pullRequestNumber: number) => {
      const { data } = await request<{ head: { sha: string } }>(repository, "read the pull request", {
        method: "GET",
        path: `${repo(repository)}/pulls/${pullRequestNumber}`
      });
      return data.head.sha;
    },

    // The paths a pull request changes, a renamed file under both its names. Null when GitHub cannot list them all.
    getPullRequestChangedPaths: async (repository: string, pullRequestNumber: number): Promise<string[] | null> => {
      const paths: string[] = [];
      for (let page = 1; page <= MAX_FILE_PAGES; page += 1) {
        // eslint-disable-next-line no-await-in-loop -- a page is asked for only when the one before it was full
        const { data } = await request<{ filename: string; previous_filename?: string }[]>(
          repository,
          "list the pull request's files",
          {
            method: "GET",
            path: `${repo(repository)}/pulls/${pullRequestNumber}/files`,
            params: { per_page: FILES_PER_PAGE, page }
          }
        );
        data.forEach((file) => {
          paths.push(file.filename);
          if (file.previous_filename) paths.push(file.previous_filename);
        });
        if (data.length < FILES_PER_PAGE) return paths;
      }
      return null;
    },

    // GitHub answers an archive request with a redirect to a download URL that is short-lived for a private
    // repository. The executor fetches it, so the archive never passes through this server.
    getArchiveUrl: async (repository: string, commitSha: string): Promise<string> => {
      const { headers } = await request(repository, "download the repository", {
        method: "GET",
        path: `${repo(repository)}/tarball/${encodeURIComponent(commitSha)}`,
        maxRedirects: 0,
        validateStatus: (status: number) => status === 302
      });
      const location = headers.location as string | undefined;
      if (!isGitHubDownloadUrl(location)) {
        throw new BadRequestError({ message: "GitHub did not say where to download the repository from." });
      }
      return location;
    },

    setCommitStatus: async (
      repository: string,
      commitSha: string,
      status: { state: TIacCommitState; description: string; targetUrl?: string; context: string }
    ) => {
      await request(repository, "set the commit status", {
        method: "POST",
        path: `${repo(repository)}/statuses/${encodeURIComponent(commitSha)}`,
        data: {
          state: status.state,
          description: status.description.slice(0, 140),
          context: status.context.slice(0, 255),
          target_url: status.targetUrl
        }
      });
    },

    // Writes the pull request's comment that carries `marker`, so the pull request holds one such comment however
    // often it is reported. Only a comment this app wrote counts: anyone can type the marker into their own.
    upsertPullRequestComment: async (
      repository: string,
      pullRequestNumber: number,
      marker: string,
      body: string,
      { isCreatedWhenMissing = true }: { isCreatedWhenMissing?: boolean } = {}
    ) => {
      const findOwnComment = async (appId: string | undefined) => {
        for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
          // eslint-disable-next-line no-await-in-loop -- a page is asked for only when the one before it was full
          const { data } = await request<
            { id: number; body?: string; performed_via_github_app?: { id: number } | null }[]
          >(repository, "list the pull request's comments", {
            method: "GET",
            path: `${repo(repository)}/issues/${pullRequestNumber}/comments`,
            params: { per_page: COMMENTS_PER_PAGE, page }
          });
          const own = data.find(
            (comment) => comment.body?.startsWith(marker) && String(comment.performed_via_github_app?.id) === appId
          );
          if (own) return own;
          if (data.length < COMMENTS_PER_PAGE) return null;
        }
        return "not-searched-fully" as const;
      };
      const { INF_APP_CONNECTION_GITHUB_IAC_APP_ID: appId } = await instanceConfigService.getOverridableEnv();
      const existing = await findOwnComment(appId);
      if (existing === "not-searched-fully") {
        // Creating a comment here would add one on every report, each past the pages the next search reads.
        logger.warn(
          `iac: the pull request has more than ${MAX_COMMENT_PAGES * COMMENTS_PER_PAGE} comments, so its plan comment was not written [repository=${repository}] [pullRequestNumber=${pullRequestNumber}]`
        );
        return;
      }
      if (existing?.body === body) return;
      if (!existing && !isCreatedWhenMissing) return;
      await request(repository, "comment on the pull request", {
        method: existing ? "PATCH" : "POST",
        path: existing
          ? `${repo(repository)}/issues/comments/${existing.id}`
          : `${repo(repository)}/issues/${pullRequestNumber}/comments`,
        data: { body }
      });
    }
  };
};
