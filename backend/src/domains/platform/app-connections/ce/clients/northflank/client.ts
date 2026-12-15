import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { NorthflankConnectionMethod } from "../../models/providers/northflank/northflank-connection-enums";
import {
  TNorthflankConnectionConfig,
  TNorthflankProject,
  TNorthflankSecretGroup
} from "../../models/providers/northflank/northflank-connection-types";

const NORTHFLANK_API_URL = "https://api.northflank.com";

export const northflankConnectionOption = () => {
  return {
    name: "Northflank" as const,
    app: AppConnectionProvider.Northflank as const,
    methods: Object.values(NorthflankConnectionMethod)
  };
};

/** Talks to the Northflank API with one connection's API token. */
export class NorthflankClient {
  constructor(private readonly connection: Pick<TNorthflankConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { credentials } = this.connection;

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
  }

  async listProjects(): Promise<TNorthflankProject[]> {
    const { credentials } = this.connection;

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
  }

  async listSecretGroups(projectId: string): Promise<TNorthflankSecretGroup[]> {
    const { credentials } = this.connection;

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
  }
}
