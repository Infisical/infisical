import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import { AxiosResponse } from "axios";

import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { BadRequestError, ForbiddenRequestError, GatewayTimeoutError, InternalServerError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnection } from "../app-connection-enums";
import { GithubTokenRespData, isGithubErrorResponse } from "../github/github-connection-fns";
import { GitHubIacConnectionMethod } from "./github-iac-connection-enums";
import { TGitHubIacConnection, TGitHubIacConnectionConfig, TGitHubIacRepository } from "./github-iac-connection-types";

const GITHUB_IAC_TOKEN_TIMEOUT_MS = 10_000;

export const getGitHubIacConnectionListItem = ({
  INF_APP_CONNECTION_GITHUB_IAC_APP_SLUG
}: {
  INF_APP_CONNECTION_GITHUB_IAC_APP_SLUG?: string;
}) => {
  return {
    name: "GitHub IaC" as const,
    app: AppConnection.GitHubIac as const,
    methods: Object.values(GitHubIacConnectionMethod) as [GitHubIacConnectionMethod.App],
    appClientSlug: INF_APP_CONNECTION_GITHUB_IAC_APP_SLUG
  };
};

// Octokit passes its request defaults to the installation token request too, so `signal` bounds that as well.
export const getGitHubIacClient = async (
  appConnection: TGitHubIacConnection,
  instanceConfigService: TInstanceConfigService,
  requestOptions?: { signal?: AbortSignal }
) => {
  const { INF_APP_CONNECTION_GITHUB_IAC_APP_ID, INF_APP_CONNECTION_GITHUB_IAC_APP_PRIVATE_KEY } =
    await instanceConfigService.getOverridableEnv();

  const { method, credentials } = appConnection;

  let client: Octokit;

  switch (method) {
    case GitHubIacConnectionMethod.App:
      if (!INF_APP_CONNECTION_GITHUB_IAC_APP_ID || !INF_APP_CONNECTION_GITHUB_IAC_APP_PRIVATE_KEY) {
        throw new BadRequestError({
          message:
            "The GitHub IaC App is not configured on this instance. An instance admin sets the INF_APP_CONNECTION_GITHUB_IAC_APP_* environment variables, then restarts Infisical."
        });
      }

      client = new Octokit({
        request: requestOptions,
        authStrategy: createAppAuth,
        auth: {
          appId: INF_APP_CONNECTION_GITHUB_IAC_APP_ID,
          privateKey: INF_APP_CONNECTION_GITHUB_IAC_APP_PRIVATE_KEY,
          installationId: credentials.installationId
        }
      });
      break;
    default:
      throw new InternalServerError({
        message: `Unhandled GitHub IaC connection method: ${method as GitHubIacConnectionMethod}`
      });
  }

  return client;
};

const allowedRepositoryIds = (appConnection: TGitHubIacConnection) => {
  const { repositoryIds } = appConnection.credentials;
  if (!repositoryIds) {
    throw new BadRequestError({
      message:
        "This GitHub IaC connection was made before Infisical recorded which repositories its GitHub user can access. Reconnect it in Organization Settings > App Connections, then try again."
    });
  }
  return new Set(repositoryIds);
};

// The installation can reach more repositories than the GitHub user who connected it, so every token is scoped to the
// one repository it is for, and refused unless that user could access the repository when they connected.
export const getGitHubIacRepositoryToken = async (
  appConnection: TGitHubIacConnection,
  instanceConfigService: TInstanceConfigService,
  repository: string
) => {
  const allowed = allowedRepositoryIds(appConnection);
  const [, name] = repository.split("/");
  // Runs are claimed and reported behind this call, and a claim the gateway gave up on waiting for is lost.
  const signal = AbortSignal.timeout(GITHUB_IAC_TOKEN_TIMEOUT_MS);
  const client = await getGitHubIacClient(appConnection, instanceConfigService, { signal });
  let scoped: { token: string; repositoryIds?: number[] };
  try {
    scoped = (await client.auth({ type: "installation", repositoryNames: [name] })) as typeof scoped;
  } catch (error) {
    if (signal.aborted) {
      throw new GatewayTimeoutError({
        message: `GitHub did not issue a token for the Infisical IaC GitHub App within ${GITHUB_IAC_TOKEN_TIMEOUT_MS / 1000} seconds. Try again shortly.`
      });
    }
    throw error;
  }
  if (!scoped.repositoryIds?.length || !scoped.repositoryIds.every((id) => allowed.has(id))) {
    throw new BadRequestError({
      message: `The GitHub user who created this connection could not access ${repository} when they connected it. Reconnect it in Organization Settings > App Connections as a user who can, or choose another repository.`
    });
  }
  return scoped.token;
};

const describeGitHubFailure = (error: unknown, action: string) => {
  const status = (error as { status?: number })?.status;
  if (status === 401 || status === 403 || status === 404) {
    return `GitHub would not ${action} (${status}). Check that the Infisical IaC GitHub App is still installed and has access to the repository.`;
  }
  return `Could not ${action} on GitHub${status ? ` (status ${status})` : ""}.`;
};

const GITHUB_PAGE_SIZE = 100;
const GITHUB_MAX_PAGES = 50;

type TGitHubPage<T> = { entries: T[]; link?: string };

// Reads a GitHub list page by page, up to 5,000 entries. A list cut short there is logged, since the picker then
// misses entries.
const listPages = async <T>(readPage: (page: number) => Promise<TGitHubPage<T>>, what: string) => {
  const entries: T[] = [];
  for (let page = 1; page <= GITHUB_MAX_PAGES; page += 1) {
    // eslint-disable-next-line no-await-in-loop -- pages are read in order and reading stops at the last one
    const batch = await readPage(page);
    entries.push(...batch.entries);
    if (!batch.link?.includes('rel="next"')) return entries;
  }
  logger.warn(`github-iac: stopped listing ${what} at ${entries.length} entries`);
  return entries;
};

export const listGitHubIacRepositories = async (
  appConnection: TGitHubIacConnection,
  instanceConfigService: TInstanceConfigService
) => {
  const allowed = allowedRepositoryIds(appConnection);
  const client = await getGitHubIacClient(appConnection, instanceConfigService);
  try {
    const repositories = await listPages<TGitHubIacRepository>(async (page) => {
      const { data, headers } = await client.request("GET /installation/repositories", {
        per_page: GITHUB_PAGE_SIZE,
        page
      });
      return { entries: data.repositories, link: headers.link };
    }, `repositories [connectionId=${appConnection.id}]`);
    return repositories.filter((repository) => allowed.has(repository.id));
  } catch (error) {
    throw new BadRequestError({ message: describeGitHubFailure(error, "list the repositories") });
  }
};

export const listGitHubIacBranches = async (
  appConnection: TGitHubIacConnection,
  repository: string,
  instanceConfigService: TInstanceConfigService
) => {
  const [owner, repo] = repository.split("/");
  let client: Octokit;
  try {
    client = new Octokit({ auth: await getGitHubIacRepositoryToken(appConnection, instanceConfigService, repository) });
  } catch (error) {
    if (error instanceof BadRequestError || error instanceof GatewayTimeoutError) throw error;
    throw new BadRequestError({ message: describeGitHubFailure(error, "list the branches") });
  }
  try {
    return await listPages<{ name: string }>(async (page) => {
      const { data, headers } = await client.request("GET /repos/{owner}/{repo}/branches", {
        owner,
        repo,
        per_page: GITHUB_PAGE_SIZE,
        page
      });
      return { entries: data, link: headers.link };
    }, `branches [connectionId=${appConnection.id}] [repository=${repository}]`);
  } catch (error) {
    throw new BadRequestError({ message: describeGitHubFailure(error, "list the branches") });
  }
};

export const validateGitHubIacConnectionCredentials = async (
  config: TGitHubIacConnectionConfig,
  instanceConfigService: TInstanceConfigService
) => {
  const { credentials, method } = config;

  const { INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_ID, INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_SECRET } =
    await instanceConfigService.getOverridableEnv();
  const { SITE_URL } = getConfig();

  if (!INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_ID || !INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_SECRET) {
    throw new BadRequestError({
      message:
        "The GitHub IaC App is not configured on this instance. An instance admin sets the INF_APP_CONNECTION_GITHUB_IAC_APP_* environment variables, then restarts Infisical."
    });
  }

  let tokenResp: AxiosResponse<GithubTokenRespData>;

  try {
    tokenResp = await request.post<GithubTokenRespData>(
      "https://github.com/login/oauth/access_token",
      new URLSearchParams({
        client_id: INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_ID,
        client_secret: INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_SECRET,
        code: credentials.code,
        redirect_uri: `${SITE_URL}/organization/app-connections/github-iac/oauth/callback`
      }).toString(),
      { headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" } }
    );

    if (isGithubErrorResponse(tokenResp?.data)) {
      throw new BadRequestError({
        message: `Unable to validate credentials: GitHub responded with an error: ${tokenResp.data.error} - ${tokenResp.data.error_description}`
      });
    }
  } catch (e: unknown) {
    if (e instanceof BadRequestError) {
      throw e;
    }

    throw new BadRequestError({
      message: "Unable to validate connection: verify credentials"
    });
  }

  if (method === GitHubIacConnectionMethod.App) {
    if (!tokenResp.data.access_token) {
      throw new InternalServerError({ message: `Missing access token: ${tokenResp.data.error}` });
    }

    const headers = {
      Accept: "application/json",
      Authorization: `Bearer ${tokenResp.data.access_token}`,
      "Accept-Encoding": "application/json"
    };
    const perPage = 100;
    let isInstallationVisible = false;
    // Bounded: a user who can see more than 5,000 installations of this app is not a real case.
    for (let page = 1; page <= 50 && !isInstallationVisible; page += 1) {
      // eslint-disable-next-line no-await-in-loop -- pages are read in order and reading stops at the match
      const { data } = await request.get<{ installations: { id: number }[] }>(
        IntegrationUrls.GITHUB_USER_INSTALLATIONS,
        { headers, params: { per_page: perPage, page } }
      );
      isInstallationVisible = data.installations.some(
        (installation) => installation.id === +credentials.installationId
      );
      if (data.installations.length < perPage) break;
    }

    if (!isInstallationVisible) {
      throw new ForbiddenRequestError({
        message: "User does not have access to the provided installation"
      });
    }

    let repositoryIds: number[];
    try {
      // Bounded like the repository picker, which lists at most 5,000 repositories.
      const repositories = await listPages<{ id: number }>(async (page) => {
        const { data, headers: responseHeaders } = await request.get<{ repositories: { id: number }[] }>(
          `${IntegrationUrls.GITHUB_USER_INSTALLATIONS}/${encodeURIComponent(credentials.installationId)}/repositories`,
          { headers, params: { per_page: GITHUB_PAGE_SIZE, page } }
        );
        return { entries: data.repositories, link: responseHeaders.link as string | undefined };
      }, `repositories the connecting user can access [installationId=${credentials.installationId}]`);
      repositoryIds = repositories.map((repository) => repository.id);
    } catch (error) {
      throw new BadRequestError({
        message: describeGitHubFailure(error, "list the repositories your account can access")
      });
    }

    if (repositoryIds.length === 0) {
      throw new BadRequestError({
        message:
          "Your GitHub account cannot access any repository this installation of the Infisical IaC GitHub App covers. Give the app access to a repository you can access, or connect as a user who can, then try again."
      });
    }

    return { installationId: credentials.installationId, repositoryIds };
  }

  throw new InternalServerError({
    message: `Unhandled GitHub connection method: ${method as GitHubIacConnectionMethod}`
  });
};
