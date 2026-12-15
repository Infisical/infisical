import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import { AxiosResponse } from "axios";

import { ExternalSystemError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { getAppConnectionMethodName } from "../../models/app-connection-method-names";
import { GitHubRadarConnectionMethod } from "../../models/providers/github-radar/github-radar-connection-enums";
import {
  TGitHubRadarConnection,
  TGitHubRadarConnectionConfig,
  TGitHubRadarRepository
} from "../../models/providers/github-radar/github-radar-connection-types";
import { GithubTokenRespData } from "../github/client";
import { isGithubErrorResponse } from "../github/errors";

export const gitHubRadarConnectionOption = ({
  INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG
}: {
  INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG?: string;
}) => {
  return {
    name: "GitHub Radar" as const,
    app: AppConnectionProvider.GitHubRadar as const,
    methods: Object.values(GitHubRadarConnectionMethod) as [GitHubRadarConnectionMethod.App],
    appClientSlug: INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG
  };
};

/** Talks to GitHub as one GitHub Radar connection's app installation. */
export class GitHubRadarClient {
  constructor(
    private readonly connection: TGitHubRadarConnection,
    private readonly instanceConfigService: TInstanceConfigService
  ) {}

  private async octokit() {
    const { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID, INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY } =
      await this.instanceConfigService.getOverridableEnv();

    const { method, credentials } = this.connection;

    let client: Octokit;

    switch (method) {
      case GitHubRadarConnectionMethod.App:
        if (!INF_APP_CONNECTION_GITHUB_RADAR_APP_ID || !INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY) {
          throw new ExternalSystemError({
            message: `GitHub ${getAppConnectionMethodName(method).replace(
              "GitHub",
              ""
            )} environment variables have not been configured`
          });
        }

        client = new Octokit({
          authStrategy: createAppAuth,
          auth: {
            appId: INF_APP_CONNECTION_GITHUB_RADAR_APP_ID,
            privateKey: INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY,
            installationId: credentials.installationId
          }
        });
        break;
      default:
        throw new ExternalSystemError({
          message: `Unhandled GitHub Radar connection method: ${method as GitHubRadarConnectionMethod}`
        });
    }

    return client;
  }

  async listRepositories() {
    const client = await this.octokit();

    const repositories: TGitHubRadarRepository[] = await client.paginate("GET /installation/repositories");

    return repositories;
  }

  // Static because it runs on the create input (an OAuth code), before there is a connection.
  static async validateCredentials(
    config: TGitHubRadarConnectionConfig,
    instanceConfigService: TInstanceConfigService
  ) {
    const { credentials, method } = config;

    const { INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_ID, INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_SECRET } =
      await instanceConfigService.getOverridableEnv();
    const { SITE_URL } = getConfig();

    if (!INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_ID || !INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_SECRET) {
      throw new ExternalSystemError({
        message: `GitHub ${getAppConnectionMethodName(method).replace(
          "GitHub",
          ""
        )} environment variables have not been configured`
      });
    }

    let tokenResp: AxiosResponse<GithubTokenRespData>;

    try {
      tokenResp = await request.get<GithubTokenRespData>("https://github.com/login/oauth/access_token", {
        params: {
          client_id: INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_ID,
          client_secret: INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_SECRET,
          code: credentials.code,
          redirect_uri: `${SITE_URL}/organization/app-connections/github-radar/oauth/callback`
        },
        headers: {
          Accept: "application/json",
          "Accept-Encoding": "application/json"
        }
      });

      if (isGithubErrorResponse(tokenResp?.data)) {
        throw new RuleViolationError({
          message: `Unable to validate credentials: GitHub responded with an error: ${tokenResp.data.error} - ${tokenResp.data.error_description}`
        });
      }
    } catch (e: unknown) {
      if (isBadRequestError(e)) {
        throw e;
      }

      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    if (method === GitHubRadarConnectionMethod.App) {
      if (!tokenResp.data.access_token) {
        throw new ExternalSystemError({ message: `Missing access token: ${tokenResp.data.error}` });
      }

      const installationsResp = await request.get<{
        installations: {
          id: number;
          account: {
            login: string;
            type: string;
            id: number;
          };
        }[];
      }>(IntegrationUrls.GITHUB_USER_INSTALLATIONS, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${tokenResp.data.access_token}`,
          "Accept-Encoding": "application/json"
        }
      });

      const matchingInstallation = installationsResp.data.installations.find(
        (installation) => installation.id === +credentials.installationId
      );

      if (!matchingInstallation) {
        throw new PermissionDeniedError({
          message: "User does not have access to the provided installation"
        });
      }
    }

    switch (method) {
      case GitHubRadarConnectionMethod.App:
        return {
          installationId: credentials.installationId
        };
      default:
        throw new ExternalSystemError({
          message: `Unhandled GitHub connection method: ${method as GitHubRadarConnectionMethod}`
        });
    }
  }
}
