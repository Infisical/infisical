import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { createRequestClient } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DigitalOceanConnectionMethod } from "../../models/providers/digital-ocean/digital-ocean-connection-constants";
import {
  TDigitalOceanApp,
  TDigitalOceanConnectionConfig,
  TDigitalOceanVariable
} from "../../models/providers/digital-ocean/digital-ocean-connection-types";

export const digitalOceanConnectionOption = () => {
  return {
    name: "Digital Ocean" as const,
    app: AppConnectionProvider.DigitalOcean as const,
    methods: Object.values(DigitalOceanConnectionMethod)
  };
};

// One Axios instance serves every Digital Ocean connection; the per-connection token goes in each request's headers
const digitalOceanRequestClient = createRequestClient({
  baseURL: `${IntegrationUrls.DIGITAL_OCEAN_API_URL}/v2`,
  headers: {
    "Content-Type": "application/json",
    Accept: "application/json"
  }
});

/** Talks to the Digital Ocean App Platform API with one connection's API token. */
export class DigitalOceanClient {
  constructor(private readonly connection: TDigitalOceanConnectionConfig) {}

  async validateCredentials() {
    try {
      await this.healthcheck();
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }

      throw new RuleViolationError({
        message: "Unable to validate connection - verify credentials"
      });
    }

    return this.connection.credentials;
  }

  async getApps() {
    const response = await digitalOceanRequestClient.get<{ apps: TDigitalOceanApp[] }>(`/apps`, {
      headers: {
        Authorization: `Bearer ${this.connection.credentials.apiToken}`
      }
    });

    return response.data.apps;
  }

  async getApp(appId: string) {
    const response = await digitalOceanRequestClient.get<{ app: TDigitalOceanApp }>(`/apps/${appId}`, {
      headers: {
        Authorization: `Bearer ${this.connection.credentials.apiToken}`
      }
    });

    return response.data.app;
  }

  async getVariables(appId: string): Promise<TDigitalOceanVariable[]> {
    const app = await this.getApp(appId);
    return app.spec.envs || [];
  }

  async putVariables(appId: string, ...input: TDigitalOceanVariable[]) {
    const response = await this.getApp(appId);

    return digitalOceanRequestClient.put(
      `/apps/${appId}`,
      {
        spec: {
          ...response.spec,
          envs: input
        }
      },
      {
        headers: {
          Authorization: `Bearer ${this.connection.credentials.apiToken}`
        }
      }
    );
  }

  async deleteVariables(appId: string, ...input: TDigitalOceanVariable[]) {
    const response = await this.getApp(appId);
    const existing = response.spec.envs || [];

    // delete variables that are not in the input (for reference, this deletes only the variables managed by Infisical)
    const inputKeys = new Set(input.map((i) => i.key));
    const variables = existing.filter((v) => !inputKeys.has(v.key));

    return digitalOceanRequestClient.put(
      `/apps/${appId}`,
      {
        spec: {
          ...response.spec,
          envs: variables
        }
      },
      {
        headers: {
          Authorization: `Bearer ${this.connection.credentials.apiToken}`
        }
      }
    );
  }

  private async healthcheck() {
    switch (this.connection.method) {
      case DigitalOceanConnectionMethod.ApiToken:
        await this.getApps();
        break;
      default:
        throw new Error(`Unsupported connection method`);
    }
  }
}
