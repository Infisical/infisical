import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { OctopusDeployConnectionMethod } from "../../models/providers/octopus-deploy/octopus-deploy-connection-enums";
import {
  TOctopusDeployConnection,
  TOctopusDeployConnectionConfig,
  TOctopusDeployProject,
  TOctopusDeployProjectResponse,
  TOctopusDeployScopeValues,
  TOctopusDeployScopeValuesResponse,
  TOctopusDeploySpace,
  TOctopusDeploySpaceResponse
} from "../../models/providers/octopus-deploy/octopus-deploy-connection-types";

export const getOctopusDeployInstanceUrl = async (config: TOctopusDeployConnectionConfig) => {
  const instanceUrl = removeTrailingSlash(config.credentials.instanceUrl);

  await blockLocalAndPrivateIpAddresses(instanceUrl);

  return instanceUrl;
};

export const getOctopusDeployConnectionListItem = () => {
  return {
    name: "Octopus Deploy" as const,
    app: AppConnectionProvider.OctopusDeploy as const,
    methods: Object.values(OctopusDeployConnectionMethod) as [OctopusDeployConnectionMethod.ApiKey]
  };
};

export const validateOctopusDeployConnectionCredentials = async (config: TOctopusDeployConnectionConfig) => {
  const instanceUrl = await getOctopusDeployInstanceUrl(config);
  const { apiKey } = config.credentials;
  try {
    await safeRequest.get(`${instanceUrl}/api/users/me`, {
      headers: {
        "X-Octopus-ApiKey": apiKey,
        "X-NuGet-ApiKey": apiKey,
        Accept: "application/json"
      }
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

  return config.credentials;
};

export const getOctopusDeploySpaces = async (
  appConnection: TOctopusDeployConnection
): Promise<TOctopusDeploySpace[]> => {
  const instanceUrl = await getOctopusDeployInstanceUrl(appConnection);
  const { apiKey } = appConnection.credentials;

  try {
    const { data } = await safeRequest.get<TOctopusDeploySpaceResponse[]>(`${instanceUrl}/api/spaces/all`, {
      headers: {
        "X-Octopus-ApiKey": apiKey,
        "X-NuGet-ApiKey": apiKey,
        Accept: "application/json"
      }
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
};

export const getOctopusDeployProjects = async (
  appConnection: TOctopusDeployConnection,
  spaceId: string
): Promise<TOctopusDeployProject[]> => {
  const instanceUrl = await getOctopusDeployInstanceUrl(appConnection);
  const { apiKey } = appConnection.credentials;

  try {
    const { data } = await safeRequest.get<TOctopusDeployProjectResponse[]>(
      `${instanceUrl}/api/${spaceId}/projects/all`,
      {
        headers: {
          "X-Octopus-ApiKey": apiKey,
          "X-NuGet-ApiKey": apiKey,
          Accept: "application/json"
        }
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
};

export const getOctopusDeployScopeValues = async (
  appConnection: TOctopusDeployConnection,
  spaceId: string,
  projectId: string
): Promise<TOctopusDeployScopeValues> => {
  const instanceUrl = await getOctopusDeployInstanceUrl(appConnection);
  const { apiKey } = appConnection.credentials;

  try {
    const { data } = await safeRequest.get<TOctopusDeployScopeValuesResponse>(
      `${instanceUrl}/api/${spaceId}/projects/${projectId}/variables`,
      {
        headers: {
          "X-Octopus-ApiKey": apiKey,
          "X-NuGet-ApiKey": apiKey,
          Accept: "application/json"
        }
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
};
