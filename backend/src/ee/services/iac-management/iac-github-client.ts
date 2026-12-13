import { AxiosError, AxiosRequestConfig } from "axios";

import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { BadRequestError } from "@app/lib/errors";
import { GitHubConnectionMethod } from "@app/services/app-connection/github/github-connection-enums";
import {
  getGitHubAppAuthToken,
  getGitHubGatewayConnectionDetails,
  getGitHubInstanceApiUrl,
  requestWithGitHubGateway,
  TGitHubAppCredentialResolverDeps
} from "@app/services/app-connection/github/github-connection-fns";
import { TGitHubConnection } from "@app/services/app-connection/github/github-connection-types";

// A repository at one commit. Larger than this is refused rather than buffered.
const MAX_SOURCE_ARCHIVE_BYTES = 100 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const SOURCE_TIMEOUT_MS = 120_000;

export type TIacGitHubClientDeps = {
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">;
  gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">;
  gitHubAppCredentials: TGitHubAppCredentialResolverDeps;
};

export type TIacCommitState = "pending" | "success" | "failure" | "error";

const describeFailure = (error: unknown, action: string) => {
  const status = (error as AxiosError)?.response?.status;
  if (status === 401 || status === 403) {
    return `GitHub refused to ${action} (${status}). Check that the app connection has access to the repository.`;
  }
  if (status === 404) {
    return `GitHub could not find what was needed to ${action}. Check the repository and branch names, and that the app connection has access to the repository.`;
  }
  return `Could not ${action} on GitHub${status ? ` (status ${status})` : ""}.`;
};

// The GitHub calls IaC makes, on one app connection. `repository` is "owner/name", validated by the caller.
export const iacGitHubClient = async (connection: TGitHubConnection, deps: TIacGitHubClientDeps) => {
  let token: string;
  switch (connection.method) {
    case GitHubConnectionMethod.OAuth:
      token = connection.credentials.accessToken;
      break;
    case GitHubConnectionMethod.Pat:
      token = connection.credentials.personalAccessToken;
      break;
    default:
      token = await getGitHubAppAuthToken(
        connection,
        deps.gatewayV2Service,
        deps.gatewayPoolService,
        deps.gitHubAppCredentials
      );
  }

  const apiBaseUrl = await getGitHubInstanceApiUrl(connection);
  const gatewayId = await deps.gatewayPoolService.resolveEffectiveGatewayId({
    gatewayId: connection.gatewayId,
    gatewayPoolId: connection.gatewayPoolId
  });
  const gatewayDetails = gatewayId
    ? await getGitHubGatewayConnectionDetails(gatewayId, apiBaseUrl, deps.gatewayV2Service)
    : undefined;

  const request = async <T>(action: string, config: AxiosRequestConfig & { path: string }) => {
    const { path, ...rest } = config;
    try {
      return await requestWithGitHubGateway<T>(
        { gatewayId },
        deps.gatewayV2Service,
        {
          timeout: REQUEST_TIMEOUT_MS,
          ...rest,
          url: `https://${apiBaseUrl}${path}`,
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28",
            ...rest.headers
          }
        },
        gatewayDetails
      );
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
        // GitHub answers with a redirect to a short-lived download URL, which is fetched below without the token.
        validateStatus: (status: number) => status === 200 || status === 302
      } as const;
      const first = await request<ArrayBuffer>("download the repository", {
        ...options,
        path: `${repo(repository)}/tarball/${encodeURIComponent(commitSha)}`
      });
      if (first.status === 200) return Buffer.from(first.data);

      const location = first.headers.location as string | undefined;
      if (!location?.startsWith("https://")) {
        throw new BadRequestError({ message: "GitHub did not say where to download the repository from." });
      }
      try {
        const download = await requestWithGitHubGateway<ArrayBuffer>({ gatewayId }, deps.gatewayV2Service, {
          ...options,
          url: location,
          validateStatus: (status: number) => status === 200
        });
        return Buffer.from(download.data);
      } catch (error) {
        throw new BadRequestError({ message: describeFailure(error, "download the repository") });
      }
    },

    createWebhook: async (repository: string, webhook: { url: string; secret: string }) => {
      const { data } = await request<{ id: number }>("register the webhook", {
        method: "POST",
        path: `${repo(repository)}/hooks`,
        data: {
          name: "web",
          active: true,
          events: ["push", "pull_request"],
          config: { url: webhook.url, content_type: "json", secret: webhook.secret }
        }
      });
      return String(data.id);
    },

    deleteWebhook: async (repository: string, webhookId: string) => {
      await request("remove the webhook", {
        method: "DELETE",
        path: `${repo(repository)}/hooks/${encodeURIComponent(webhookId)}`,
        validateStatus: (status: number) => status === 204 || status === 404
      });
    },

    setCommitStatus: async (
      repository: string,
      commitSha: string,
      status: { state: TIacCommitState; description: string; targetUrl?: string }
    ) => {
      await request("set the commit status", {
        method: "POST",
        path: `${repo(repository)}/statuses/${encodeURIComponent(commitSha)}`,
        data: {
          state: status.state,
          description: status.description.slice(0, 140),
          context: "infisical/iac",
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
