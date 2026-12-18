import { GitbeakerRequestError, Gitlab } from "@gitbeaker/rest";
import { AxiosError, HttpStatusCode } from "axios";

/* eslint-disable no-await-in-loop */
import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { RateLimitError } from "@app/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { GitLabAccessTokenType, GitLabConnectionMethod } from "../../models/providers/gitlab/gitlab-connection-enums";
import {
  TGitLabConnection,
  TGitLabConnectionConfig,
  TGitLabGroup,
  TGitLabProject,
  TGitLabRequestAuth,
  TGitLabServiceAccount
} from "../../models/providers/gitlab/gitlab-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { gitLabErrorMessage, throwGitLabListError } from "./errors";

interface GitLabOAuthTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  created_at: number;
  scope?: string;
}

export type TGitLabClientDeps = {
  connectionAccessService: TRefreshedCredentialsWriter;
  instanceConfigService: TInstanceConfigService;
};

const GITLAB_SERVICE_ACCOUNTS_PAGE_SIZE = 100;
const GITLAB_SERVICE_ACCOUNTS_MAX_PAGES = 50;

export const gitLabConnectionOption = ({
  INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID
}: {
  INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID?: string;
}) => ({
  name: "GitLab" as const,
  app: AppConnectionProvider.GitLab as const,
  methods: Object.values(GitLabConnectionMethod) as [GitLabConnectionMethod.AccessToken, GitLabConnectionMethod.OAuth],
  oauthClientId: INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID
});

/** The instance's base URL, normalized so two references to one instance compare equal. */
export const resolveGitLabInstanceUrl = (instanceUrl?: string) =>
  instanceUrl ? removeTrailingSlash(instanceUrl) : IntegrationUrls.GITLAB_URL;

export const getGitLabInstanceUrl = async (instanceUrl?: string) => {
  const gitLabInstanceUrl = resolveGitLabInstanceUrl(instanceUrl);

  await blockLocalAndPrivateIpAddresses(gitLabInstanceUrl);

  return gitLabInstanceUrl;
};

/** A Gitbeaker client for one access token, for callers that already hold a valid token. */
export const createGitLabSdkClient = async (accessToken: string, instanceUrl?: string, isOAuth = false) => {
  const host = await getGitLabInstanceUrl(instanceUrl);

  const client = new Gitlab<true>({
    host,
    ...(isOAuth ? { oauthToken: accessToken } : { token: accessToken }),
    camelize: true
  });

  return client;
};

/** Authenticates as a token rather than the connection, for calls a token makes about itself. */
export const gitLabTokenRequestAuth = (instanceUrl: string | undefined, token: string): TGitLabRequestAuth => ({
  instanceUrl,
  headers: { "PRIVATE-TOKEN": token }
});

// Direct REST API calls (everything not on the gitbeaker client) go through here, so a change to how requests reach
// GitLab, such as gateway support, is made in one place.
export const gitLabRequest = async <T>(
  auth: TGitLabRequestAuth,
  {
    method,
    path,
    data,
    params,
    retry = true
  }: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    data?: unknown;
    params?: Record<string, unknown>;
    retry?: boolean;
  }
) => {
  const url = `${resolveGitLabInstanceUrl(auth.instanceUrl)}/api/v4${path}`;
  const options = {
    headers: data === undefined ? auth.headers : { ...auth.headers, "Content-Type": "application/json" },
    ...(params && { params }),
    ...(!retry && { "axios-retry": { retries: 0 } })
  };

  if (method === "GET") return safeRequest.get<T>(url, options);
  if (method === "DELETE") return safeRequest.delete<T>(url, options);
  return safeRequest.post<T>(url, data, options);
};

export const getGitLabCurrentUserId = async (auth: TGitLabRequestAuth) => {
  const { data } = await gitLabRequest<{ id: number }>(auth, { method: "GET", path: "/user" });

  return data.id.toString();
};

// Validation is static since it runs on the create input (an OAuth code), before a connection exists.
export class GitLabClient {
  constructor(
    private readonly connection: TGitLabConnection,
    private readonly deps: TGitLabClientDeps
  ) {}

  private static gitLabAuthHeaders(method: GitLabConnectionMethod, accessToken: string): Record<string, string> {
    return method === GitLabConnectionMethod.OAuth
      ? { Authorization: `Bearer ${accessToken}` }
      : { "PRIVATE-TOKEN": accessToken };
  }

  private static async exchangeOAuthCode(
    code: string,
    instanceConfigService: TInstanceConfigService,
    instanceUrl?: string
  ): Promise<GitLabOAuthTokenResponse> {
    const { INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID, INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET } =
      await instanceConfigService.getOverridableEnv();
    const { SITE_URL, isCloud } = getConfig();
    if (
      !INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET ||
      !INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID ||
      !SITE_URL ||
      isCloud
    ) {
      throw new ExternalSystemError({
        message: `GitLab environment variables have not been configured`
      });
    }

    try {
      const payload = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID,
        client_secret: INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET,
        redirect_uri: `${SITE_URL}/organization/app-connections/gitlab/oauth/callback`
      });
      const url = await getGitLabInstanceUrl(instanceUrl);

      const response = await safeRequest.post<GitLabOAuthTokenResponse>(`${url}/oauth/token`, payload.toString(), {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        }
      });

      if (!response.data) {
        throw new ExternalSystemError({
          message: "Failed to exchange OAuth code: Empty response"
        });
      }

      return response.data;
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to exchange OAuth code: ${error.message}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to exchange OAuth code"
      });
    }
  }

  static async validateCredentials(config: TGitLabConnectionConfig, instanceConfigService: TInstanceConfigService) {
    const { credentials: inputCredentials, method } = config;

    let accessToken: string;
    let oauthData: GitLabOAuthTokenResponse | null = null;

    if (method === GitLabConnectionMethod.OAuth && "code" in inputCredentials) {
      oauthData = await GitLabClient.exchangeOAuthCode(
        inputCredentials.code,
        instanceConfigService,
        inputCredentials.instanceUrl
      );
      accessToken = oauthData.access_token;
    } else if (method === GitLabConnectionMethod.AccessToken && "accessToken" in inputCredentials) {
      accessToken = inputCredentials.accessToken;
    } else {
      throw new RuleViolationError({
        message: "Invalid credentials for the selected connection method"
      });
    }

    try {
      const client = await createGitLabSdkClient(
        accessToken,
        inputCredentials.instanceUrl,
        method === GitLabConnectionMethod.OAuth
      );
      await client.Users.showCurrentUser();
    } catch (error: unknown) {
      logger.error(error, "Error validating GitLab connection credentials");

      if (error instanceof GitbeakerRequestError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message ?? "Unknown error"}${error.cause?.description && error.message !== "Unauthorized" ? `. Cause: ${error.cause.description}` : ""}`
        });
      }

      throw new RuleViolationError({
        message: `Failed to validate credentials: ${(error as Error)?.message || "verify credentials"}`
      });
    }

    if (method === GitLabConnectionMethod.OAuth && oauthData) {
      return {
        accessToken,
        instanceUrl: inputCredentials.instanceUrl,
        refreshToken: oauthData.refresh_token,
        expiresAt: new Date(Date.now() + oauthData.expires_in * 1000 - 60000),
        tokenType: oauthData.token_type,
        createdAt: new Date(oauthData.created_at * 1000)
      };
    }

    return inputCredentials;
  }

  async refreshAccessToken(refreshToken: string): Promise<string> {
    const { instanceUrl } = this.connection.credentials;
    const { connectionAccessService, instanceConfigService } = this.deps;

    const { INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID, INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET } =
      await instanceConfigService.getOverridableEnv();
    const { SITE_URL, isCloud } = getConfig();
    if (
      !INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET ||
      !INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID ||
      !SITE_URL ||
      // Cloud instances do not support OAuth authentication
      isCloud
    ) {
      throw new ExternalSystemError({
        message: `GitLab environment variables have not been configured`
      });
    }

    const payload = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID,
      client_secret: INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET,
      redirect_uri: `${SITE_URL}/organization/app-connections/gitlab/oauth/callback`
    });

    try {
      const url = await getGitLabInstanceUrl(instanceUrl);
      const { data } = await safeRequest.post<GitLabOAuthTokenResponse>(`${url}/oauth/token`, payload.toString(), {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        }
      });

      const expiresAt = new Date(Date.now() + data.expires_in * 1000 - 600000);

      await connectionAccessService.saveRefreshedCredentials(this.connection.id, {
        instanceUrl,
        tokenType: data.token_type,
        createdAt: new Date(data.created_at * 1000).toISOString(),
        refreshToken: data.refresh_token,
        accessToken: data.access_token,
        expiresAt
      });

      // Callers keep using the connection they passed in (a clone URL, a second client). Left as it was, they would
      // send the expired access token, or refresh again with a refresh token GitLab has already retired.
      Object.assign(this.connection.credentials, {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt
      });

      return data.access_token;
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to refresh GitLab token: ${error.message}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to refresh GitLab token"
      });
    }
  }

  async createSdkClient() {
    const accessToken = await this.getAccessToken();

    const client = await createGitLabSdkClient(
      accessToken,
      this.connection.credentials.instanceUrl,
      this.connection.method === GitLabConnectionMethod.OAuth
    );

    return client;
  }

  /** Resolves the connection's credentials once, refreshing an expired OAuth token, for a series of requests. */
  async getRequestAuth(): Promise<TGitLabRequestAuth> {
    const accessToken = await this.getAccessToken();

    return {
      instanceUrl: this.connection.credentials.instanceUrl,
      headers: GitLabClient.gitLabAuthHeaders(this.connection.method, accessToken)
    };
  }

  async listProjects({ search, limit }: { search?: string; limit?: number } = {}): Promise<TGitLabProject[]> {
    const accessToken = await this.getAccessToken();

    try {
      const client = await createGitLabSdkClient(
        accessToken,
        this.connection.credentials.instanceUrl,
        this.connection.method === GitLabConnectionMethod.OAuth
      );
      const projects = await client.Projects.all({
        pagination: "offset",
        ...(limit !== undefined ? { perPage: limit } : {}),
        ...(search ? { search } : {}),
        maxPages: 1,
        archived: false,
        includePendingDelete: false,
        membership: true,
        includeHidden: false,
        imported: false,
        searchNamespaces: !!search
      });

      return projects.map((project) => ({
        name: project.pathWithNamespace,
        id: project.id.toString()
      }));
    } catch (error: unknown) {
      return throwGitLabListError(error, "projects");
    }
  }

  async listGroups({ search, limit }: { search?: string; limit?: number } = {}): Promise<TGitLabGroup[]> {
    const client = await this.getNavigationClient();
    if (!client) return [];

    try {
      const groups = await client.Groups.all({
        pagination: "offset",
        ...(limit !== undefined ? { perPage: limit } : {}),
        maxPages: 1,
        orderBy: "name",
        sort: "asc",
        minAccessLevel: 50,
        ...(search ? { search } : {})
      });

      return groups.map((group) => ({
        id: group.id.toString(),
        name: group.name,
        fullName: group.fullName,
        fullPath: group.fullPath
      }));
    } catch (error: unknown) {
      return throwGitLabListError(error, "groups");
    }
  }

  async listGroupServiceAccounts(groupId: string): Promise<TGitLabServiceAccount[]> {
    const auth = await this.getRequestAuth();
    const serviceAccounts: TGitLabServiceAccount[] = [];

    try {
      // a rotation can't target the connection's own identity, so it isn't offered
      const connectionUserId = await getGitLabCurrentUserId(auth);

      let page = 1;
      for (let pagesRead = 0; pagesRead < GITLAB_SERVICE_ACCOUNTS_MAX_PAGES; pagesRead += 1) {
        const { data, headers: responseHeaders } = await gitLabRequest<
          { id: number; username: string; name: string }[]
        >(auth, {
          method: "GET",
          path: `/groups/${encodeURIComponent(groupId)}/service_accounts`,
          params: { page, per_page: GITLAB_SERVICE_ACCOUNTS_PAGE_SIZE, order_by: "username", sort: "asc" }
        });

        serviceAccounts.push(
          ...data
            .filter((serviceAccount) => serviceAccount.id.toString() !== connectionUserId)
            .map((serviceAccount) => ({
              id: serviceAccount.id.toString(),
              username: serviceAccount.username,
              name: serviceAccount.name
            }))
        );

        // GitLab leaves x-next-page empty on the last page
        const nextPage = Number(responseHeaders["x-next-page"]);
        if (!nextPage) return serviceAccounts;
        page = nextPage;
      }
    } catch (error: unknown) {
      if (error instanceof AxiosError && error.response?.status === HttpStatusCode.TooManyRequests) {
        throw new RateLimitError({
          message: "GitLab rate limit reached while loading service accounts. Wait a moment and try again."
        });
      }

      if (error instanceof AxiosError && error.response?.status === HttpStatusCode.Forbidden) {
        throw new RuleViolationError({
          message: `The GitLab connection cannot list the service accounts of group '${groupId}'. The connection's user needs the Owner role on the group.`
        });
      }

      throw new RuleViolationError({
        message: `Failed to list the service accounts of GitLab group '${groupId}': ${gitLabErrorMessage(error)}`
      });
    }

    logger.warn(
      `listGitLabGroupServiceAccounts: stopped after ${GITLAB_SERVICE_ACCOUNTS_MAX_PAGES} pages [connectionId=${this.connection.id}] [groupId=${groupId}]`
    );

    return serviceAccounts;
  }

  private async getAccessToken() {
    const { connection } = this;

    if (
      connection.method === GitLabConnectionMethod.OAuth &&
      connection.credentials.refreshToken &&
      new Date(connection.credentials.expiresAt) < new Date()
    ) {
      return this.refreshAccessToken(connection.credentials.refreshToken);
    }

    return connection.credentials.accessToken;
  }

  private async getNavigationClient() {
    if (
      this.connection.method === GitLabConnectionMethod.AccessToken &&
      this.connection.credentials.accessTokenType === GitLabAccessTokenType.Project
    ) {
      return null;
    }

    return this.createSdkClient();
  }
}
