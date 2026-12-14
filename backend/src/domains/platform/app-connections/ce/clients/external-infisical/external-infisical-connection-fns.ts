import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { safeRequest } from "@app/lib/validator";
import { TIdentityUaDALFactory } from "@app/services/identity-ua/identity-ua-dal";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ExternalInfisicalConnectionMethod } from "../../models/providers/external-infisical/external-infisical-connection-enums";
import {
  TExternalInfisicalConnection,
  TExternalInfisicalConnectionConfig
} from "../../models/providers/external-infisical/external-infisical-connection-types";

export type TRemoteProject = {
  id: string;
  name: string;
  slug: string;
  environments: Array<{ id: string; name: string; slug: string }>;
};

export type TRemoteEnvironmentFolderTree = Record<
  string,
  { id: string; name: string; slug: string; folders: Array<{ id: string; name: string; path: string }> }
>;

export const getExternalInfisicalConnectionListItem = () => {
  return {
    name: "Infisical" as const,
    app: AppConnectionProvider.ExternalInfisical as const,
    methods: Object.values(ExternalInfisicalConnectionMethod) as [
      ExternalInfisicalConnectionMethod.MachineIdentityUniversalAuth
    ]
  };
};

export const getExternalInfisicalAccessToken = async (credentials: {
  instanceUrl: string;
  machineIdentityClientId: string;
  machineIdentityClientSecret: string;
}): Promise<string> => {
  const { instanceUrl, machineIdentityClientId, machineIdentityClientSecret } = credentials;

  const { data } = await safeRequest.post<{ accessToken: string; expiresIn: number; tokenType: string }>(
    `${instanceUrl}/api/v1/auth/universal-auth/login`,
    {
      clientId: machineIdentityClientId,
      clientSecret: machineIdentityClientSecret
    }
  );

  return data.accessToken;
};

export const validateExternalInfisicalConnectionCredentials = async (
  config: TExternalInfisicalConnectionConfig,
  identityUaDAL: Pick<TIdentityUaDALFactory, "findOne">
) => {
  const { credentials: inputCredentials } = config;

  const localIdentity = await identityUaDAL.findOne({
    clientId: inputCredentials.machineIdentityClientId
  });

  if (localIdentity) {
    throw new RuleViolationError({
      message:
        "Cannot create an Infisical connection targeting the same instance. Use a machine identity from a different Infisical instance."
    });
  }

  try {
    await getExternalInfisicalAccessToken(inputCredentials);
  } catch (error: unknown) {
    if (isBadRequestError(error)) {
      throw error;
    }
    if (error instanceof AxiosError) {
      throw new RuleViolationError({
        message: `Failed to validate credentials: ${error.message || "Unknown error"}`
      });
    }
    throw new RuleViolationError({
      message: "Unable to validate connection: verify credentials"
    });
  }

  return inputCredentials;
};

const getAuthHeaders = async (connection: TExternalInfisicalConnection) => {
  const token = await getExternalInfisicalAccessToken(connection.credentials);
  return { Authorization: `Bearer ${token}` };
};

const getBaseUrl = (connection: TExternalInfisicalConnection) => connection.credentials.instanceUrl.replace(/\/$/, "");

export const listExternalInfisicalProjects = async (
  connection: TExternalInfisicalConnection
): Promise<TRemoteProject[]> => {
  const baseUrl = getBaseUrl(connection);
  const headers = await getAuthHeaders(connection);
  try {
    const { data } = await safeRequest.get<{
      projects: Array<{
        id: string;
        name: string;
        slug: string;
        environments?: Array<{ id: string; name: string; slug: string }>;
      }>;
    }>(`${baseUrl}/api/v1/projects`, { headers, params: { type: "secret-manager" } });
    return (data.projects ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      environments: p.environments ?? []
    }));
  } catch (error: unknown) {
    if (isBadRequestError(error)) {
      throw error;
    }
    if (error instanceof AxiosError) {
      throw new RuleViolationError({
        message: `Failed to list projects from remote Infisical: ${error.message || "Unknown error"}`
      });
    }
    throw new RuleViolationError({
      message: "Unable to list projects from remote Infisical",
      cause: error as Error
    });
  }
};

export const getEnvironmentFolderTree = async (
  connection: TExternalInfisicalConnection,
  projectId: string
): Promise<TRemoteEnvironmentFolderTree> => {
  const baseUrl = getBaseUrl(connection);
  const headers = await getAuthHeaders(connection);
  try {
    const { data } = await safeRequest.get<TRemoteEnvironmentFolderTree>(
      `${baseUrl}/api/v1/projects/${projectId}/environment-folder-tree`,
      { headers }
    );
    return data ?? {};
  } catch (error: unknown) {
    if (isBadRequestError(error)) {
      throw error;
    }
    if (error instanceof AxiosError) {
      throw new RuleViolationError({
        message: `Failed to get folder tree from remote Infisical: ${error.message || "Unknown error"}`
      });
    }
    throw new RuleViolationError({
      message: "Unable to get folder tree from remote Infisical",
      cause: error as Error
    });
  }
};
