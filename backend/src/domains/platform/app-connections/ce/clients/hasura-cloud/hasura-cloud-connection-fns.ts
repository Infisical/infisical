import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { HasuraCloudConnectionMethod } from "../../models/providers/hasura-cloud/hasura-cloud-connection-enums";
import {
  THasuraCloudConnection,
  THasuraCloudConnectionConfig,
  THasuraCloudProject
} from "../../models/providers/hasura-cloud/hasura-cloud-connection-types";

export const HASURA_CLOUD_API_URL = "https://data.pro.hasura.io/v1/graphql";

export const hasuraCloudGraphqlRequest = async <T = unknown>(
  accessToken: string,
  body: { query: string; variables?: Record<string, unknown> }
): Promise<T> => {
  const response = await request.post<T>(HASURA_CLOUD_API_URL, body, {
    headers: {
      Authorization: `pat ${accessToken}`,
      "Content-Type": "application/json"
    }
  });

  return response.data;
};

export const getHasuraCloudConnectionListItem = () => {
  return {
    name: "Hasura Cloud" as const,
    app: AppConnectionProvider.HasuraCloud as const,
    methods: Object.values(HasuraCloudConnectionMethod) as [HasuraCloudConnectionMethod.AccessToken]
  };
};

export const validateHasuraCloudConnectionCredentials = async (config: THasuraCloudConnectionConfig) => {
  const { accessToken } = config.credentials;

  try {
    const responseBody = await hasuraCloudGraphqlRequest<{
      data?: { projects?: unknown[] };
      errors?: { message: string }[];
    }>(accessToken, { query: "query { projects { name tenant { id } } }" });

    if (responseBody.errors?.length || !responseBody.data?.projects) {
      throw new RuleViolationError({
        message: "Unable to validate connection: invalid access token"
      });
    }
  } catch (error) {
    if (isBadRequestError(error)) throw error;

    throw new RuleViolationError({
      message: "Unable to validate connection: invalid access token"
    });
  }

  return config.credentials;
};

export const listHasuraCloudProjects = async (
  appConnection: THasuraCloudConnection
): Promise<THasuraCloudProject[]> => {
  const { accessToken } = appConnection.credentials;

  try {
    const responseBody = await hasuraCloudGraphqlRequest<{
      data?: { projects?: { id: string; name: string; tenant: { id: string } }[] };
      errors?: { message: string }[];
    }>(accessToken, { query: "query listProjects { projects { id name tenant { id } } }" });

    if (responseBody.errors?.length || !responseBody.data?.projects) {
      throw new RuleViolationError({
        message: "Failed to list projects: invalid response from Hasura Cloud"
      });
    }

    return responseBody.data.projects.map((project) => ({
      id: project.id,
      name: project.name,
      tenantId: project.tenant.id
    }));
  } catch (error) {
    if (isBadRequestError(error)) throw error;

    throw new RuleViolationError({
      message: "Unable to list projects from Hasura Cloud"
    });
  }
};
