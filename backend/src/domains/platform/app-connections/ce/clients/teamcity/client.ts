import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TeamCityConnectionMethod } from "../../models/providers/teamcity/teamcity-connection-enums";
import {
  TTeamCityConnectionConfig,
  TTeamCityListProjectsResponse
} from "../../models/providers/teamcity/teamcity-connection-types";

export const teamCityConnectionOption = () => ({
  name: "TeamCity" as const,
  app: AppConnectionProvider.TeamCity as const,
  methods: Object.values(TeamCityConnectionMethod) as [TeamCityConnectionMethod.AccessToken]
});

/** Talks to a TeamCity server with one connection's access token. */
export class TeamCityClient {
  constructor(private readonly connection: Pick<TTeamCityConnectionConfig, "credentials">) {}

  async resolveInstanceUrl() {
    const instanceUrl = removeTrailingSlash(this.connection.credentials.instanceUrl);

    await blockLocalAndPrivateIpAddresses(instanceUrl);

    return instanceUrl;
  }

  async validateCredentials() {
    const instanceUrl = await this.resolveInstanceUrl();

    const { accessToken } = this.connection.credentials;

    try {
      await safeRequest.get(`${instanceUrl}/app/rest/server`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json"
        }
      });
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    return this.connection.credentials;
  }

  async listProjects() {
    const instanceUrl = await this.resolveInstanceUrl();
    const { accessToken } = this.connection.credentials;

    const resp = await safeRequest.get<TTeamCityListProjectsResponse>(
      `${instanceUrl}/app/rest/projects?fields=project(id,name,buildTypes(buildType(id,name)))`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json"
        }
      }
    );

    return resp.data.project;
  }
}
