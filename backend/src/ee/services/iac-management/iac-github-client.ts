import { AxiosError, AxiosRequestConfig } from "axios";

import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { request as httpRequest } from "@app/lib/config/request";
import { BadRequestError, InternalServerError } from "@app/lib/errors";
import { getGitHubIacInstallationToken, TGitHubIacConnection } from "@app/services/app-connection/github-iac";

// A repository at one commit. Larger than this is refused rather than buffered.
const MAX_SOURCE_ARCHIVE_BYTES = 100 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const SOURCE_TIMEOUT_MS = 120_000;
const GITHUB_API_URL = "https://api.github.com";

// Where GitHub sends an archive download. Anything else in a redirect is refused, so a redirect can never point
// this server at an internal address.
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
// the caller.
export const iacGitHubClient = async (
  connection: TGitHubIacConnection,
  instanceConfigService: TInstanceConfigService
) => {
  let token: string;
  try {
    token = await getGitHubIacInstallationToken(connection, instanceConfigService);
  } catch (error) {
    if (error instanceof InternalServerError) throw error;
    throw new BadRequestError({
      message:
        "GitHub would not issue a token for this installation. Check that the Infisical IaC GitHub App is still installed."
    });
  }

  const request = async <T>(action: string, config: AxiosRequestConfig & { path: string }) => {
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
      const { data } = await request<{ commit: { sha: string; commit: { message: string } } }>("read the branch", {
        method: "GET",
        path: `${repo(repository)}/branches/${encodeURIComponent(branch)}`
      });
      return { commitSha: data.commit.sha, message: data.commit.commit.message };
    },

    downloadArchive: async (repository: string, commitSha: string): Promise<Buffer> => {
      const options = {
        method: "GET",
        responseType: "arraybuffer",
        timeout: SOURCE_TIMEOUT_MS,
        maxContentLength: MAX_SOURCE_ARCHIVE_BYTES,
        maxRedirects: 0,
        // GitHub answers with a redirect to a short-lived download URL, which is fetched below without the token.
        validateStatus: (status: number) => status === 200 || status === 302
      } as const;
      const first = await request<ArrayBuffer>("download the repository", {
        ...options,
        path: `${repo(repository)}/tarball/${encodeURIComponent(commitSha)}`
      });
      if (first.status === 200) return Buffer.from(first.data);

      const location = first.headers.location as string | undefined;
      if (!isGitHubDownloadUrl(location)) {
        throw new BadRequestError({ message: "GitHub did not say where to download the repository from." });
      }
      try {
        const download = await httpRequest.request<ArrayBuffer>({
          ...options,
          url: location,
          validateStatus: (status: number) => status === 200
        });
        return Buffer.from(download.data);
      } catch (error) {
        throw new BadRequestError({ message: describeFailure(error, "download the repository") });
      }
    },

    setCommitStatus: async (
      repository: string,
      commitSha: string,
      status: { state: TIacCommitState; description: string; targetUrl?: string; context: string }
    ) => {
      await request("set the commit status", {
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

    commentOnPullRequest: async (repository: string, pullRequestNumber: number, body: string) => {
      await request("comment on the pull request", {
        method: "POST",
        path: `${repo(repository)}/issues/${pullRequestNumber}/comments`,
        data: { body }
      });
    }
  };
};
