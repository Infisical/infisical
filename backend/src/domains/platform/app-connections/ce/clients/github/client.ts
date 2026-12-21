import { AxiosError, AxiosRequestConfig, AxiosResponse } from "axios";
import https from "https";
import RE2 from "re2";

import {
  EntityNotFoundError,
  ExternalSystemError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  getMissingGatewayMessage,
  TGatewayConnectionService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { request as httpRequest } from "@app/lib/config/request";
import { crypto } from "@app/lib/crypto";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";
import { TGitHubAppDALFactory } from "@app/services/github-app/github-app-dal";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { getAppConnectionMethodName } from "../../models/app-connection-method-names";
import { TConvertedGitHubAppManifest, TGitHubAppInstanceType } from "../../models/github-app";
import { GitHubConnectionMethod } from "../../models/providers/github/github-connection-enums";
import { TGitHubConnection, TGitHubConnectionConfig } from "../../models/providers/github/github-connection-types";
import { TResolvedGitHubAppCredentials } from "../../services/dependencies";
import { isGithubErrorResponse, sanitizeGitHubAxiosError } from "./errors";

export type TGitHubAppCredentialResolverDeps = {
  gitHubAppDAL: Pick<TGitHubAppDALFactory, "findOne">;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
};

type TGitHubGatewayConnectionService = Pick<
  TGatewayConnectionService,
  "getPlatformConnectionDetailsByGatewayId" | "withProxy"
>;

type TGitHubGatewayConnectionDetails = Awaited<
  ReturnType<TGatewayConnectionService["getPlatformConnectionDetailsByGatewayId"]>
>;

export type TGitHubClientDeps = TGitHubAppCredentialResolverDeps & {
  gatewayConnectionService: TGitHubGatewayConnectionService;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

export const resolveGitHubAppCredentials = async (
  {
    gitHubAppId,
    orgId,
    projectId
  }: {
    gitHubAppId?: string | null;
    orgId: string;
    projectId?: string | null;
  },
  { gitHubAppDAL, kmsDataKeyService, instanceConfigService }: TGitHubAppCredentialResolverDeps
): Promise<TResolvedGitHubAppCredentials> => {
  if (gitHubAppId) {
    const app = await gitHubAppDAL.findOne({ id: gitHubAppId, orgId });
    if (!app || (projectId !== undefined && app.projectId && app.projectId !== projectId)) {
      throw new RuleViolationError({
        message: `GitHub App with id ${gitHubAppId} not found in this ${projectId ? "project" : "organization"}.`
      });
    }

    // Project-scoped apps are encrypted with the project's data key, org-scoped apps with the
    // org's, mirroring how app connection credentials are encrypted per scope.
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
      app.projectId
        ? { type: KmsDataKey.SecretManager, projectId: app.projectId }
        : { type: KmsDataKey.Organization, orgId }
    );

    return {
      appId: app.appId,
      slug: app.slug,
      clientId: app.clientId,
      clientSecret: decryptor({ cipherTextBlob: app.encryptedClientSecret }).toString(),
      privateKey: decryptor({ cipherTextBlob: app.encryptedPrivateKey }).toString(),
      host: app.host ?? null,
      instanceType: (app.instanceType as "cloud" | "server" | undefined) ?? "cloud"
    };
  }

  const {
    INF_APP_CONNECTION_GITHUB_APP_ID,
    INF_APP_CONNECTION_GITHUB_APP_SLUG,
    INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID,
    INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET,
    INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY,
    INF_APP_CONNECTION_GITHUB_APP_HOST
  } = await instanceConfigService.getOverridableEnv();

  if (
    !INF_APP_CONNECTION_GITHUB_APP_ID ||
    !INF_APP_CONNECTION_GITHUB_APP_SLUG ||
    !INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID ||
    !INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET ||
    !INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY
  ) {
    const missingEnvVars = Object.entries({
      INF_APP_CONNECTION_GITHUB_APP_ID,
      INF_APP_CONNECTION_GITHUB_APP_SLUG,
      INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID,
      INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET,
      INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY
    })
      .filter(([, value]) => !value)
      .map(([key]) => key);

    throw new ExternalSystemError({
      message: `GitHub App environment variables have not been configured. Missing: ${missingEnvVars.join(", ")}`
    });
  }

  // Bind the shared app to its server-configured host (defaults to github.com).
  // This prevents callers from redirecting the OAuth exchange to an arbitrary host
  // and receiving the shared client secret.
  const sharedAppHost = INF_APP_CONNECTION_GITHUB_APP_HOST ?? null;

  return {
    appId: INF_APP_CONNECTION_GITHUB_APP_ID,
    slug: INF_APP_CONNECTION_GITHUB_APP_SLUG,
    clientId: INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID,
    clientSecret: INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET,
    privateKey: INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY,
    host: sharedAppHost,
    instanceType: null
  };
};

export const gitHubConnectionOption = ({
  INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID,
  INF_APP_CONNECTION_GITHUB_APP_SLUG
}: {
  INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID?: string;
  INF_APP_CONNECTION_GITHUB_APP_SLUG?: string;
}) => {
  return {
    name: "GitHub" as const,
    app: AppConnectionProvider.GitHub as const,
    methods: Object.values(GitHubConnectionMethod) as [GitHubConnectionMethod.App, GitHubConnectionMethod.OAuth],
    oauthClientId: INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID,
    appClientSlug: INF_APP_CONNECTION_GITHUB_APP_SLUG
  };
};

export const resolveGitHubInstanceApiUrl = async (config: {
  credentials: Pick<TGitHubConnectionConfig["credentials"], "host" | "instanceType">;
}) => {
  const host = config.credentials.host || "github.com";

  await blockLocalAndPrivateIpAddresses(`https://${host}`);

  let apiBase: string;
  if (config.credentials.instanceType === "server") {
    apiBase = `${host}/api/v3`;
  } else {
    await blockLocalAndPrivateIpAddresses(`https://api.${host}`);
    apiBase = `api.${host}`;
  }

  return apiBase;
};

const PLATFORM_GITHUB_CREDENTIAL_HOST = "github.com";

export const assertPlatformGitHubHostAllowed = (host?: string | null) => {
  const { isCloud } = getConfig();
  const normalizedHost = (host || PLATFORM_GITHUB_CREDENTIAL_HOST).trim().toLowerCase();

  if (isCloud && normalizedHost !== PLATFORM_GITHUB_CREDENTIAL_HOST) {
    throw new RuleViolationError({
      message:
        "GitHub App and OAuth connections to a custom host (e.g. GitHub Enterprise Server) are only supported on self-hosted Infisical, where you can register your own GitHub App. To use a custom host, self-host Infisical — or use the Personal Access Token method on Infisical Cloud."
    });
  }
};

export const resolveGitHubGatewayConnectionDetails = async (
  gatewayId: string,
  targetHost: string,
  gatewayConnectionService: TGitHubGatewayConnectionService
): Promise<TGitHubGatewayConnectionDetails | undefined> => {
  const urlString = targetHost.includes("://") ? targetHost : `https://${targetHost}`;
  let hostname: string;
  try {
    ({ hostname } = new URL(urlString));
  } catch {
    throw new RuleViolationError({ message: `GitHub connection host '${targetHost}' is not a valid URL` });
  }

  // Deliberately unguarded: only a genuinely missing gateway may come back as undefined, because
  // the caller renders that as "gateway not found". Swallowing the resolver's own failures here
  // (unreachable transport, missing org gateway config) would report a healthy but offline gateway
  // as deleted, and tell the user to remove a configuration that is fine.
  return gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost: hostname,
    targetPort: 443
  });
};

export const requestWithGitHubGateway = async <T>(
  appConnection: { gatewayId?: string | null },
  gatewayConnectionService: TGitHubGatewayConnectionService,
  requestConfig: AxiosRequestConfig,
  gatewayConnectionDetails?: TGitHubGatewayConnectionDetails
): Promise<AxiosResponse<T>> => {
  const { gatewayId } = appConnection;

  if (!requestConfig.url) {
    throw new RuleViolationError({ message: "GitHub connection request is missing a target URL" });
  }

  // If no gateway is configured, issue the request directly through safeRequest, which validates
  // the target host (including server-provided pagination URLs), pins the connection to the
  // validated IPs, and disables redirect following.
  if (!gatewayId) {
    return safeRequest.request<T>({ ...requestConfig, url: requestConfig.url });
  }

  const url = new URL(requestConfig.url);

  await blockLocalAndPrivateIpAddresses(url.toString());

  const [targetHost] = await verifyHostInputValidity({ host: url.host, isGateway: true, isDynamicSecret: false });

  // Callers that already resolved the gateway pass the details in; the rest are resolved here, so
  // omitting that argument cannot turn a healthy gateway into the "not found" throw below.
  const connectionDetails =
    gatewayConnectionDetails ??
    (await resolveGitHubGatewayConnectionDetails(gatewayId, targetHost, gatewayConnectionService));

  // Falling through here would silently bypass the gateway this connection is pinned to.
  if (!connectionDetails) {
    throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
  }

  return gatewayConnectionService.withProxy(
    async (proxyPort) => {
      const httpsAgent = new https.Agent({
        ...getTlsServerNameOptions(targetHost)
      });

      url.protocol = "https:";
      url.host = `localhost:${proxyPort}`;

      const finalRequestConfig: AxiosRequestConfig = {
        ...requestConfig,
        url: url.toString(),
        httpsAgent,
        headers: {
          ...requestConfig.headers,
          Host: targetHost
        }
      };

      try {
        return await httpRequest.request(finalRequestConfig);
      } catch (error) {
        const axiosError = error as AxiosError;
        logger.error(
          { message: axiosError.message, data: axiosError.response?.data },
          "Error during GitHub gateway request:"
        );
        throw error;
      }
    },
    {
      protocol: GatewayProxyProtocol.Tcp,
      ...connectionDetails
    }
  );
};

// The defaults are what app connections send. The GitHub dynamic secret signs its key exactly as entered, with a
// shorter window and the v3 Accept header, so it passes its own values.
export const signGitHubAppJwt = (
  appId: string,
  privateKey: string,
  { iatBackdateSeconds = 60, expiresInSeconds = 5 * 60, trimKeyLines = true } = {}
) => {
  const appPrivateKey = trimKeyLines
    ? privateKey
        .split("\n")
        .map((line) => line.trim())
        .join("\n")
    : privateKey;

  const now = Math.floor(Date.now() / 1000);
  // Backdate iat by 60s per GitHub's recommendation: GitHub rejects app JWTs whose iat is in the
  // future relative to their clock, so a slightly fast server clock would cause intermittent 401s.
  return crypto.jwt().sign({ iat: now - iatBackdateSeconds, exp: now + expiresInSeconds, iss: appId }, appPrivateKey, {
    algorithm: "RS256"
  });
};

export const gitHubAppJwtHeaders = (appJwt: string, accept = "application/vnd.github+json") => ({
  Accept: accept,
  Authorization: `Bearer ${appJwt}`,
  "X-GitHub-Api-Version": "2022-11-28"
});

/** Mints an installation access token. `apiUrl` includes the scheme; `send` is the transport the caller trusts. */
export const requestGitHubInstallationAccessToken = <T>({
  apiUrl,
  installationId,
  appJwt,
  accept,
  send
}: {
  apiUrl: string;
  installationId: string | number;
  appJwt: string;
  accept?: string;
  send: (requestConfig: AxiosRequestConfig & { url: string }) => Promise<AxiosResponse<T>>;
}) =>
  send({
    url: `${apiUrl}/app/installations/${String(installationId)}/access_tokens`,
    method: "POST",
    headers: gitHubAppJwtHeaders(appJwt, accept)
  });

type GitHubOrganization = {
  login: string;
  id: number;
  type: string;
};

type GitHubRepository = {
  id: number;
  name: string;
  owner: GitHubOrganization;
  permissions?: {
    admin: boolean;
    maintain: boolean;
    push: boolean;
    triage: boolean;
    pull: boolean;
  };
};

type GitHubEnvironment = {
  id: number;
  name: string;
};

type TGitHubManifestResponse = {
  id: number;
  slug: string;
  client_id: string;
  client_secret: string;
  pem: string;
  html_url: string;
  owner?: { login?: string } | null;
};

export type GithubTokenRespData = {
  access_token?: string;
  scope: string;
  token_type: string;
  error?: string;
};

type TGitHubUserInstallation = {
  id: number;
  app_id: number;
  account: {
    login: string;
    type: string;
  };
};

// Validation is static since it runs on the create input (an OAuth code), before a connection exists.
export class GitHubClient {
  constructor(
    private readonly connection: TGitHubConnection,
    private readonly deps: TGitHubClientDeps
  ) {}

  private static parseGitHubLinkHeader(linkHeader: string | undefined): Record<string, string> {
    if (!linkHeader) return {};

    const links: Record<string, string> = {};
    const segments = linkHeader.split(",");
    const re = new RE2(/<([^>]+)>;\s*rel="([^"]+)"/);

    for (const segment of segments) {
      const match = re.exec(segment.trim());
      if (match) {
        const url = match[1];
        const rel = match[2];
        links[rel] = url;
      }
    }
    return links;
  }

  private static extractNextPageUrl(linkHeader: string | undefined): string | null {
    const links = GitHubClient.parseGitHubLinkHeader(linkHeader);
    return links.next || null;
  }

  private static async listGitHubUserInstallations(
    apiBaseUrl: string,
    accessToken: string,
    requestFn: (
      requestConfig: AxiosRequestConfig & { url: string }
    ) => Promise<AxiosResponse<{ installations: TGitHubUserInstallation[] }>>
  ): Promise<TGitHubUserInstallation[]> {
    const installations: TGitHubUserInstallation[] = [];
    const MAX_PAGES = 100;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { data } = await requestFn({
        url: `https://${apiBaseUrl}/user/installations`,
        method: "GET",
        params: { per_page: 100, page },
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${accessToken}`,
          "X-GitHub-Api-Version": "2022-11-28"
        }
      });

      const pageInstallations = data.installations ?? [];
      installations.push(...pageInstallations);

      if (pageInstallations.length < 100) {
        break;
      }
    }

    return installations;
  }

  private static async exchangeGitHubOAuthCode({
    host,
    clientId,
    clientSecret,
    code,
    requestFn
  }: {
    host: string;
    clientId: string;
    clientSecret: string;
    code: string;
    requestFn: (requestConfig: AxiosRequestConfig & { url: string }) => Promise<AxiosResponse<GithubTokenRespData>>;
  }): Promise<AxiosResponse<GithubTokenRespData>> {
    const { SITE_URL } = getConfig();

    return requestFn({
      url: `https://${host}/login/oauth/access_token`,
      method: "POST",
      data: {
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: `${SITE_URL}/organization/app-connections/github/oauth/callback`
      },
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      }
    });
  }

  async getAppAuthToken() {
    const appConnection = this.connection;
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;

    if (appConnection.method !== GitHubConnectionMethod.App) {
      throw new ExternalSystemError({ message: "Cannot generate GitHub App token for non-app connection" });
    }

    const {
      appId,
      privateKey,
      host: appHost,
      instanceType: appInstanceType
    } = await resolveGitHubAppCredentials(
      {
        gitHubAppId: appConnection.credentials.gitHubAppId,
        orgId: appConnection.orgId,
        projectId: appConnection.projectId ?? null
      },
      this.deps
    );

    // Always target the server-configured host the app is bound to, never the host stored on the
    // connection: the signed app JWT (and any installation token minted from it) must never leave
    // for a host that isn't the app's own. For an org-managed app this is the host on the app record;
    // for the shared instance app it's INF_APP_CONNECTION_GITHUB_APP_HOST (null = github.com). The
    // caller-supplied connection host is never trusted for either. instanceType is authoritative only
    // for org-managed apps; the shared app's instanceType still comes from the connection, since it
    // only shapes the API URL path and not the destination host.
    const effectiveCredentials = appConnection.credentials.gitHubAppId
      ? { host: appHost ?? undefined, instanceType: appInstanceType ?? "cloud" }
      : { host: appHost ?? undefined, instanceType: appConnection.credentials.instanceType };

    assertPlatformGitHubHostAllowed(effectiveCredentials.host);

    const appJwt = signGitHubAppJwt(appId, privateKey);

    const apiBaseUrl = await resolveGitHubInstanceApiUrl({ credentials: effectiveCredentials });
    const { installationId } = appConnection.credentials;

    const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });

    const gatewayConnectionDetails = effectiveGatewayId
      ? await resolveGitHubGatewayConnectionDetails(effectiveGatewayId, apiBaseUrl, gatewayConnectionService)
      : undefined;

    const response = await requestGitHubInstallationAccessToken<{ token: string; expires_at: string }>({
      apiUrl: `https://${apiBaseUrl}`,
      installationId,
      appJwt,
      send: (requestConfig) =>
        requestWithGitHubGateway<{ token: string; expires_at: string }>(
          { gatewayId: effectiveGatewayId },
          gatewayConnectionService,
          requestConfig,
          gatewayConnectionDetails
        )
    });

    return response.data.token;
  }

  async paginate<T, R = T[]>(path: string, dataMapper?: (data: R) => T[]): Promise<T[]> {
    const appConnection = this.connection;
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;
    const { credentials, method } = appConnection;

    let token: string;

    switch (method) {
      case GitHubConnectionMethod.OAuth:
        token = credentials.accessToken;
        break;
      case GitHubConnectionMethod.Pat:
        token = credentials.personalAccessToken;
        break;
      default:
        token = await this.getAppAuthToken();
    }

    const apiBaseUrl = await resolveGitHubInstanceApiUrl(appConnection);
    const initialUrlObj = new URL(`https://${apiBaseUrl}${path}`);
    initialUrlObj.searchParams.set("per_page", "100");

    const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });
    const gatewayConnectionDetails = effectiveGatewayId
      ? await resolveGitHubGatewayConnectionDetails(effectiveGatewayId, apiBaseUrl, gatewayConnectionService)
      : undefined;
    const fetchPage = (url: string) =>
      requestWithGitHubGateway<R>(
        { gatewayId: effectiveGatewayId },
        gatewayConnectionService,
        {
          url,
          method: "GET",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28"
          }
        },
        gatewayConnectionDetails
      );
    const toItems = (data: R) => (dataMapper ? dataMapper(data) : (data as unknown as T[]));

    let results: T[] = [];
    const maxIterations = 1000;

    const firstResponse = await fetchPage(initialUrlObj.toString());
    results = results.concat(toItems(firstResponse.data));

    const linkHeader = GitHubClient.parseGitHubLinkHeader(firstResponse.headers.link as string | undefined);
    const lastPageUrl = linkHeader.last;

    // If there's a last page URL, get its page number and concurrently fetch every page starting from 2 to last
    if (lastPageUrl) {
      const lastPageParam = new URL(lastPageUrl).searchParams.get("page");
      const totalPages = lastPageParam ? parseInt(lastPageParam, 10) : 1;

      const pageRequests: Promise<AxiosResponse<R>>[] = [];

      for (let pageNum = 2; pageNum <= totalPages && pageNum - 1 < maxIterations; pageNum += 1) {
        const pageUrlObj = new URL(initialUrlObj.toString());
        pageUrlObj.searchParams.set("page", pageNum.toString());
        pageRequests.push(fetchPage(pageUrlObj.toString()));
      }
      const responses = await Promise.all(pageRequests);

      for (const response of responses) {
        results = results.concat(toItems(response.data));
      }
    } else {
      // Fallback in case last link isn't present
      let url: string | null = GitHubClient.extractNextPageUrl(firstResponse.headers.link as string | undefined);
      let i = 1;

      while (url && i < maxIterations) {
        // eslint-disable-next-line no-await-in-loop
        const response = await fetchPage(url);
        results = results.concat(toItems(response.data));

        url = GitHubClient.extractNextPageUrl(response.headers.link as string | undefined);
        i += 1;
      }
    }

    return results;
  }

  async listRepositories() {
    if (this.connection.method === GitHubConnectionMethod.App) {
      return this.paginate<GitHubRepository, { repositories: GitHubRepository[] }>(
        "/installation/repositories",
        (data) => data.repositories
      );
    }

    const repos = await this.paginate<GitHubRepository>("/user/repos");

    return repos.filter((repo) => repo.permissions?.admin);
  }

  async listOrganizations() {
    if (this.connection.method === GitHubConnectionMethod.App) {
      const installationRepositories = await this.paginate<GitHubRepository, { repositories: GitHubRepository[] }>(
        "/installation/repositories",
        (data) => data.repositories
      );

      const organizationMap: Record<string, GitHubOrganization> = {};
      installationRepositories.forEach((repo) => {
        if (repo.owner.type === "Organization") {
          organizationMap[repo.owner.id] = repo.owner;
        }
      });

      return Object.values(organizationMap);
    }

    return this.paginate<GitHubOrganization>("/user/orgs");
  }

  async listEnvironments(owner: string, repo: string) {
    try {
      return await this.paginate<GitHubEnvironment, { environments: GitHubEnvironment[] }>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/environments`,
        (data) => data.environments
      );
    } catch (error) {
      const axiosError = error as AxiosError;
      if (axiosError.response?.status === 404) return [];
      throw error;
    }
  }

  static async convertGitHubAppManifest(
    {
      code,
      host,
      instanceType,
      gatewayId,
      gatewayPoolId
    }: {
      code: string;
      host: string | null;
      instanceType: TGitHubAppInstanceType;
      gatewayId: string | null;
      gatewayPoolId: string | null;
    },
    {
      gatewayConnectionService,
      gatewayRoutingService
    }: Pick<TGitHubClientDeps, "gatewayConnectionService" | "gatewayRoutingService">
  ): Promise<TConvertedGitHubAppManifest> {
    try {
      const apiBaseUrl = await resolveGitHubInstanceApiUrl({
        credentials: { host: host || undefined, instanceType }
      });

      const requestConfig: AxiosRequestConfig & { url: string } = {
        url: `https://${apiBaseUrl}/app-manifests/${encodeURIComponent(code)}/conversions`,
        method: "POST",
        data: {},
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28"
        }
      };

      const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({ gatewayId, gatewayPoolId });

      const { data } = effectiveGatewayId
        ? await requestWithGitHubGateway<TGitHubManifestResponse>(
            { gatewayId: effectiveGatewayId },
            gatewayConnectionService,
            requestConfig,
            await resolveGitHubGatewayConnectionDetails(effectiveGatewayId, apiBaseUrl, gatewayConnectionService)
          )
        : await safeRequest.request<TGitHubManifestResponse>(requestConfig);

      return {
        id: data.id,
        slug: data.slug,
        clientId: data.client_id,
        clientSecret: data.client_secret,
        privateKey: data.pem,
        htmlUrl: data.html_url,
        ownerLogin: data.owner?.login ?? null
      };
    } catch (err) {
      logger.error(
        {
          ...sanitizeGitHubAxiosError(err),
          instanceType,
          host: host || "github.com",
          gatewayId,
          gatewayPoolId
        },
        `Failed to exchange GitHub App manifest code [instanceType=${instanceType}] [host=${host || "github.com"}] [gatewayId=${
          gatewayId ?? "null"
        }] [gatewayPoolId=${gatewayPoolId ?? "null"}]`
      );
      throw new RuleViolationError({
        message:
          "Failed to exchange GitHub App manifest code. The code may be expired or invalid. Please try registering the GitHub App again."
      });
    }
  }

  // Runs when an app is deleted, at which point its private key is gone, so any installation left on GitHub could
  // never be used again. Failures are logged, never thrown: the user can still uninstall from GitHub.
  static async uninstallGitHubAppInstallations(
    { appId, privateKey, host, instanceType }: TResolvedGitHubAppCredentials,
    gitHubAppId: string
  ): Promise<void> {
    try {
      // The host comes from the stored app record, never the caller.
      assertPlatformGitHubHostAllowed(host ?? undefined);

      const apiBaseUrl = await resolveGitHubInstanceApiUrl({
        credentials: { host: host ?? undefined, instanceType: instanceType ?? "cloud" }
      });

      const headers = gitHubAppJwtHeaders(signGitHubAppJwt(appId, privateKey));

      const installationIds: number[] = [];
      let page = 1;
      for (;;) {
        // Pages are fetched one after another since the total isn't known up front.
        // eslint-disable-next-line no-await-in-loop
        const { data } = await safeRequest.get<{ id: number }[]>(`https://${apiBaseUrl}/app/installations`, {
          params: { per_page: 100, page },
          headers
        });
        installationIds.push(...data.map((installation) => installation.id));
        if (data.length < 100) break;
        page += 1;
      }

      const results = await Promise.allSettled(
        installationIds.map((installationId) =>
          safeRequest.delete(`https://${apiBaseUrl}/app/installations/${installationId}`, { headers })
        )
      );

      results.forEach((result, idx) => {
        if (result.status === "rejected") {
          // 404 means the installation is already gone, which is the desired end state.
          const reason = result.reason as AxiosError;
          if (reason?.response?.status !== 404) {
            logger.warn(
              { err: reason, installationId: installationIds[idx], gitHubAppId },
              `Failed to uninstall GitHub App installation [installationId=${installationIds[idx]}] [gitHubAppId=${gitHubAppId}]`
            );
          }
        }
      });
    } catch (err) {
      logger.warn(err, `Failed to uninstall GitHub App installations [gitHubAppId=${gitHubAppId}]`);
    }
  }

  static async validateCredentials(
    config: TGitHubConnectionConfig,
    gatewayConnectionService: TGitHubGatewayConnectionService,
    deps: TGitHubAppCredentialResolverDeps
  ) {
    const { credentials, method } = config;

    let resolvedAppCredentials: TResolvedGitHubAppCredentials | undefined;
    if (method === GitHubConnectionMethod.App) {
      resolvedAppCredentials = await resolveGitHubAppCredentials(
        { gitHubAppId: credentials.gitHubAppId, orgId: config.orgId, projectId: config.projectId ?? null },
        deps
      );

      // Bind the connection's host to the server-configured host for the resolved app, for both the
      // shared instance app (INF_APP_CONNECTION_GITHUB_APP_HOST, null = github.com) and org-managed apps.
      // The caller-supplied host is never persisted, so the shared client secret / app JWT and any token
      // minted from them can only ever be sent to the app's own host. instanceType is authoritative only
      // for org-managed apps; the shared app's instanceType still comes from the caller (it only shapes
      // the API URL path, not the destination host).
      const mutableCredentials = credentials as { host?: string; instanceType: "cloud" | "server" };
      mutableCredentials.host = resolvedAppCredentials.host ?? undefined;
      if (credentials.gitHubAppId) {
        mutableCredentials.instanceType = resolvedAppCredentials.instanceType ?? "cloud";
      }
    }

    if (method === GitHubConnectionMethod.App && !credentials.code) {
      throw new RuleViolationError({ message: "GitHub App code required" });
    }

    const apiBaseUrl = await resolveGitHubInstanceApiUrl(config);
    const gatewayConnectionDetails = config.gatewayId
      ? await resolveGitHubGatewayConnectionDetails(config.gatewayId, apiBaseUrl, gatewayConnectionService)
      : undefined;
    const resolvedConfig = { gatewayId: config.gatewayId };

    // PAT validation
    if (method === GitHubConnectionMethod.Pat) {
      try {
        await requestWithGitHubGateway(
          resolvedConfig,
          gatewayConnectionService,
          {
            url: `https://${apiBaseUrl}/user`,
            method: "GET",
            headers: {
              Accept: "application/vnd.github+json",
              Authorization: `Bearer ${credentials.personalAccessToken}`,
              "X-GitHub-Api-Version": "2022-11-28"
            }
          },
          gatewayConnectionDetails
        );

        return {
          personalAccessToken: credentials.personalAccessToken,
          instanceType: credentials.instanceType,
          host: credentials.host
        };
      } catch (e: unknown) {
        logger.error(sanitizeGitHubAxiosError(e), "Unable to verify GitHub PAT connection");

        throw new RuleViolationError({
          message: "Unable to validate Personal Access Token: verify token has proper permissions"
        });
      }
    }

    const { INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID, INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_SECRET } =
      await deps.instanceConfigService.getOverridableEnv();

    let clientId: string | undefined;
    let clientSecret: string | undefined;

    if (method === GitHubConnectionMethod.App) {
      // Resolved above so the host could be bound before any credential use.
      clientId = resolvedAppCredentials!.clientId;
      clientSecret = resolvedAppCredentials!.clientSecret;
    } else {
      clientId = INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID;
      clientSecret = INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_SECRET;
    }

    if (!clientId || !clientSecret) {
      throw new ExternalSystemError({
        message: `GitHub ${getAppConnectionMethodName(method).replace(
          "GitHub",
          ""
        )} environment variables have not been configured`
      });
    }

    let tokenResp: AxiosResponse<GithubTokenRespData>;
    const host = credentials.host || "github.com";

    assertPlatformGitHubHostAllowed(host);

    const oauthGatewayConnectionDetails = config.gatewayId
      ? await resolveGitHubGatewayConnectionDetails(config.gatewayId, host, gatewayConnectionService)
      : undefined;

    const oauthCode = credentials.code;
    if (!oauthCode) {
      throw new RuleViolationError({ message: "GitHub authorization code required" });
    }

    try {
      tokenResp = await GitHubClient.exchangeGitHubOAuthCode({
        host,
        clientId,
        clientSecret,
        code: oauthCode,
        requestFn: (requestConfig) =>
          requestWithGitHubGateway<GithubTokenRespData>(
            resolvedConfig,
            gatewayConnectionService,
            requestConfig,
            oauthGatewayConnectionDetails
          )
      });

      if (isGithubErrorResponse(tokenResp?.data)) {
        throw new RuleViolationError({
          message: `Unable to validate credentials: GitHub responded with an error: ${tokenResp.data.error} - ${tokenResp.data.error_description}`
        });
      }
    } catch (e: unknown) {
      logger.error(sanitizeGitHubAxiosError(e), "Unable to verify GitHub connection");

      if (isBadRequestError(e)) {
        throw e;
      }

      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    if (tokenResp.status !== 200) {
      throw new RuleViolationError({
        message: `Unable to validate credentials: GitHub responded with a status code of ${tokenResp.status} (${tokenResp.statusText}). Verify credentials and try again.`
      });
    }

    let resolvedInstallationId: string | undefined;

    if (method === GitHubConnectionMethod.App) {
      if (!tokenResp.data.access_token) {
        throw new ExternalSystemError({ message: `Missing access token: ${tokenResp.data.error}` });
      }

      // installations are scoped to this GitHub App since the token is a user-to-server token
      const installations = await GitHubClient.listGitHubUserInstallations(
        apiBaseUrl,
        tokenResp.data.access_token,
        (requestConfig) =>
          requestWithGitHubGateway<{ installations: TGitHubUserInstallation[] }>(
            resolvedConfig,
            gatewayConnectionService,
            requestConfig,
            gatewayConnectionDetails
          )
      );

      // The installation is selected through GitHub's own install UI and returned to us as an explicit
      // installationId (required), never auto-resolved from the user's accessible installations, so we
      // can't bind to an account the user merely belongs to rather than one they intended.
      const { installationId } = credentials;
      const matchingInstallation = installations.find((installation) => installation.id === +installationId);

      if (!matchingInstallation) {
        throw new PermissionDeniedError({
          message: "User does not have access to the provided installation"
        });
      }

      resolvedInstallationId = installationId;
    }

    switch (method) {
      case GitHubConnectionMethod.App:
        return {
          installationId: resolvedInstallationId as string,
          gitHubAppId: credentials.gitHubAppId ?? null,
          instanceType: credentials.instanceType,
          host: credentials.host
        };
      case GitHubConnectionMethod.OAuth:
        return {
          accessToken: tokenResp.data.access_token,
          instanceType: credentials.instanceType,
          host: credentials.host
        };
      default:
        throw new ExternalSystemError({
          message: `Unhandled GitHub connection method: ${method as GitHubConnectionMethod}`
        });
    }
  }
}
