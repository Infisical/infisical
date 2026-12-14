import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DevinConnectionMethod } from "../../models/providers/devin/devin-connection-enums";
import { TDevinConnectionConfig } from "../../models/providers/devin/devin-connection-types";

export const getDevinConnectionListItem = () => {
  return {
    name: "Devin" as const,
    app: AppConnectionProvider.Devin as const,
    methods: Object.values(DevinConnectionMethod) as [DevinConnectionMethod.ApiKey]
  };
};

export const validateDevinConnectionCredentials = async (config: TDevinConnectionConfig) => {
  const { apiKey } = config.credentials;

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

  return config.credentials;
};
