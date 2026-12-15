import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { OctopusDeployConnectionMethod } from "../../models/providers/octopus-deploy/octopus-deploy-connection-enums";
import {
  TOctopusDeployConnectionConfig,
  TOctopusDeployProject,
  TOctopusDeployProjectResponse,
  TOctopusDeployScopeValues,
  TOctopusDeployScopeValuesResponse,
  TOctopusDeploySpace,
  TOctopusDeploySpaceResponse
} from "../../models/providers/octopus-deploy/octopus-deploy-connection-types";

export const octopusDeployConnectionOption = () => ({
  name: "Octopus Deploy" as const,
  app: AppConnectionProvider.OctopusDeploy as const,
  methods: Object.values(OctopusDeployConnectionMethod) as [OctopusDeployConnectionMethod.ApiKey]
});

/** Talks to an Octopus Deploy server with one connection's API key. */
export class OctopusDeployClient {
  constructor(private readonly connection: Pick<TOctopusDeployConnectionConfig, "credentials">) {}

  async resolveInstanceUrl() {
    const instanceUrl = removeTrailingSlash(this.connection.credentials.instanceUrl);

    await blockLocalAndPrivateIpAddresses(instanceUrl);

    return instanceUrl;
  }

  async validateCredentials() {
    const instanceUrl = await this.resolveInstanceUrl();
    try {
      await safeRequest.get(`${instanceUrl}/api/users/me`, {
        headers: this.headers
      });
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate Octopus Deploy credentials: ${error.message || "Unknown error"}`
        });
      }

      throw new RuleViolationError({
        message: `Failed to validate Octopus Deploy credentials - verify API key is correct`
      });
    }

    return this.connection.credentials;
  }

  async listSpaces(): Promise<TOctopusDeploySpace[]> {
    const instanceUrl = await this.resolveInstanceUrl();

    try {
      const { data } = await safeRequest.get<TOctopusDeploySpaceResponse[]>(`${instanceUrl}/api/spaces/all`, {
        headers: this.headers
      });

      return data.map((space) => ({
        id: space.Id,
        name: space.Name,
        slug: space.Slug,
        isDefault: space.IsDefault
      }));
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        const errorMessage = (error.response?.data as { error: { ErrorMessage: string } })?.error?.ErrorMessage;

        throw new RuleViolationError({
          message: `Failed to list Octopus Deploy spaces: ${errorMessage || "Unknown error"}`,
          cause: error.response?.data
        });
      }

      throw new RuleViolationError({
        message: "Unable to list Octopus Deploy spaces",
        cause: error
      });
    }
  }

  async listProjects(spaceId: string): Promise<TOctopusDeployProject[]> {
    const instanceUrl = await this.resolveInstanceUrl();

    try {
      const { data } = await safeRequest.get<TOctopusDeployProjectResponse[]>(
        `${instanceUrl}/api/${spaceId}/projects/all`,
        {
          headers: this.headers
        }
      );

      return data.map((project) => ({
        id: project.Id,
        name: project.Name,
        slug: project.Slug
      }));
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        const errorMessage = (error.response?.data as { error: { ErrorMessage: string } })?.error?.ErrorMessage;

        throw new RuleViolationError({
          message: `Failed to list Octopus Deploy projects: ${errorMessage || "Unknown error"}`,
          cause: error.response?.data
        });
      }

      throw new RuleViolationError({
        message: "Unable to list Octopus Deploy projects",
        cause: error
      });
    }
  }

  async getScopeValues(spaceId: string, projectId: string): Promise<TOctopusDeployScopeValues> {
    const instanceUrl = await this.resolveInstanceUrl();

    try {
      const { data } = await safeRequest.get<TOctopusDeployScopeValuesResponse>(
        `${instanceUrl}/api/${spaceId}/projects/${projectId}/variables`,
        {
          headers: this.headers
        }
      );

      const { ScopeValues } = data;

      const scopeValues: TOctopusDeployScopeValues = {
        environments: ScopeValues.Environments.map((environment) => ({
          id: environment.Id,
          name: environment.Name
        })),
        roles: ScopeValues.Roles.map((role) => ({
          id: role.Id,
          name: role.Name
        })),
        machines: ScopeValues.Machines.map((machine) => ({
          id: machine.Id,
          name: machine.Name
        })),
        processes: ScopeValues.Processes.map((process) => ({
          id: process.Id,
          name: process.Name
        })),
        actions: ScopeValues.Actions.map((action) => ({
          id: action.Id,
          name: action.Name
        })),
        channels: ScopeValues.Channels.map((channel) => ({
          id: channel.Id,
          name: channel.Name
        }))
      };

      return scopeValues;
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        const errorMessage = (error.response?.data as { error: { ErrorMessage: string } })?.error?.ErrorMessage;

        throw new RuleViolationError({
          message: `Failed to get Octopus Deploy scope values: ${errorMessage || "Unknown error"}`,
          cause: error.response?.data
        });
      }

      throw new RuleViolationError({
        message: "Unable to get Octopus Deploy scope values",
        cause: error
      });
    }
  }

  private get headers() {
    const { apiKey } = this.connection.credentials;

    return {
      "X-Octopus-ApiKey": apiKey,
      "X-NuGet-ApiKey": apiKey,
      Accept: "application/json"
    };
  }
}
