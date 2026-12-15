import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DevinConnectionMethod } from "../../models/providers/devin/devin-connection-enums";
import { TDevinConnectionConfig } from "../../models/providers/devin/devin-connection-types";

export const devinConnectionOption = () => ({
  name: "Devin" as const,
  app: AppConnectionProvider.Devin as const,
  methods: Object.values(DevinConnectionMethod) as [DevinConnectionMethod.ApiKey]
});

/** Talks to the Devin API with one connection's API key. */
export class DevinClient {
  constructor(private readonly connection: Pick<TDevinConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { apiKey } = this.connection.credentials;

    try {
      await request.get(`${IntegrationUrls.DEVIN_API_URL}/v3/self`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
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
}
