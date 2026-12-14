import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { NorthflankConnectionMethod } from "../../models/providers/northflank/northflank-connection-enums";
import {
  TNorthflankConnection,
  TNorthflankConnectionConfig,
  TNorthflankProject,
  TNorthflankSecretGroup
} from "../../models/providers/northflank/northflank-connection-types";

const NORTHFLANK_API_URL = "https://api.northflank.com";

export const getNorthflankConnectionListItem = () => {
  return {
    name: "Northflank" as const,
    app: AppConnectionProvider.Northflank as const,
    methods: Object.values(NorthflankConnectionMethod)
  };
};

export const validateNorthflankConnectionCredentials = async (config: TNorthflankConnectionConfig) => {
  const { credentials } = config;

  try {
    await request.get(`${NORTHFLANK_API_URL}/v1/projects`, {
      headers: {
        Authorization: `Bearer ${credentials.apiToken}`,
        Accept: "application/json"
      }
    });
  } catch (error: unknown) {
    if (error instanceof AxiosError) {
      throw new RuleViolationError({
        message: `Failed to validate Northflank credentials: ${error.message || "Unknown error"}`
      });
    }

    throw new RuleViolationError({
      message: `Failed to validate Northflank credentials - verify API token is correct`
    });
  }

  return credentials;
};

export const listNorthflankProjects = async (appConnection: TNorthflankConnection): Promise<TNorthflankProject[]> => {
  const { credentials } = appConnection;

  try {
    const {
      data: {
        data: { projects }
      }
    } = await request.get<{ data: { projects: TNorthflankProject[] } }>(`${NORTHFLANK_API_URL}/v1/projects`, {
      headers: {
        Authorization: `Bearer ${credentials.apiToken}`,
        Accept: "application/json"
      }
    });

    return projects;
  } catch (error: unknown) {
    if (error instanceof AxiosError) {
      throw new RuleViolationError({
        message: `Failed to list Northflank projects: ${error.message || "Unknown error"}`
      });
    }

    throw new RuleViolationError({
      message: "Unable to list Northflank projects",
      cause: error
    });
  }
};

export const listSecretGroups = async (
  appConnection: TNorthflankConnection,
  projectId: string
): Promise<TNorthflankSecretGroup[]> => {
  const { credentials } = appConnection;

  try {
    const {
      data: {
        data: { secrets }
      }
    } = await request.get<{ data: { secrets: TNorthflankSecretGroup[] } }>(
      `${NORTHFLANK_API_URL}/v1/projects/${projectId}/secrets`,
      {
        headers: {
          Authorization: `Bearer ${credentials.apiToken}`,
          Accept: "application/json"
        }
      }
    );

    return secrets;
  } catch (error: unknown) {
    if (error instanceof AxiosError) {
      throw new RuleViolationError({
        message: `Failed to list Northflank secret groups: ${error.message || "Unknown error"}`
      });
    }

    throw new RuleViolationError({
      message: "Unable to list Northflank secret groups",
      cause: error
    });
  }
};
