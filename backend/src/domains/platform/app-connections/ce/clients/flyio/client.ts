import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { FlyioConnectionMethod } from "../../models/providers/flyio/flyio-connection-enums";
import { TFlyioApp, TFlyioConnectionConfig } from "../../models/providers/flyio/flyio-connection-types";

export const flyioConnectionOption = () => {
  return {
    name: "Fly.io" as const,
    app: AppConnectionProvider.Flyio as const,
    methods: Object.values(FlyioConnectionMethod) as [FlyioConnectionMethod.AccessToken]
  };
};

/** Talks to the Fly.io GraphQL API with one connection's access token. */
export class FlyioClient {
  constructor(private readonly connection: Pick<TFlyioConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { accessToken } = this.connection.credentials;

    try {
      const resp = await request.post<{ data: { viewer: { id: string | null; email: string } } | null }>(
        IntegrationUrls.FLYIO_API_URL,
        { query: "query { viewer { id email } }" },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json"
          }
        }
      );

      if (resp.data.data === null) {
        throw new RuleViolationError({
          message: "Unable to validate connection: Invalid access token provided."
        });
      }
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

  async listApps() {
    const { accessToken } = this.connection.credentials;

    const resp = await request.post<{ data: { apps: { nodes: TFlyioApp[] } } }>(
      IntegrationUrls.FLYIO_API_URL,
      {
        query:
          "query GetApps { apps { nodes { id name hostname status organization { id slug } currentRelease { version status createdAt } } } }"
      },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json"
        }
      }
    );

    return resp.data.data.apps.nodes;
  }
}
