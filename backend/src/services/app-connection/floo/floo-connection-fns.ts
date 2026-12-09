import { AxiosError } from "axios";

import { request } from "@app/lib/config/request";
import { BadRequestError } from "@app/lib/errors";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import { FlooConnectionMethod } from "./floo-connection-enums";
import { TFlooApp, TFlooConnection, TFlooConnectionConfig } from "./floo-connection-types";

// Floo API base URL. Floo apps are managed through the Floo API with a
// Floo API key sent as a bearer token (the same key used as FLOO_KEY
// with the Floo MCP server at https://api.getfloo.com/mcp).
export const FLOO_API_URL = "https://api.getfloo.com/api/v1";

export const getFlooConnectionListItem = () => {
  return {
    name: "Floo" as const,
    app: AppConnection.Floo as const,
    methods: Object.values(FlooConnectionMethod) as [FlooConnectionMethod.ApiKey]
  };
};

export const validateFlooConnectionCredentials = async (config: TFlooConnectionConfig) => {
  const { apiKey } = config.credentials;

  try {
    const resp = await request.get<{ apps?: TFlooApp[] }>(`${FLOO_API_URL}/apps`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      }
    });

    if (!resp.data) {
      throw new BadRequestError({
        message: "Unable to validate connection: Invalid API key provided."
      });
    }
  } catch (error: unknown) {
    if (error instanceof AxiosError) {
      throw new BadRequestError({
        message: `Failed to validate credentials: ${error.message || "Unknown error"}`
      });
    }
    throw new BadRequestError({
      message: "Unable to validate connection: verify credentials"
    });
  }

  return config.credentials;
};

export const listFlooApps = async (appConnection: TFlooConnection) => {
  const { apiKey } = appConnection.credentials;

  const resp = await request.get<{ apps: TFlooApp[] }>(`${FLOO_API_URL}/apps`, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    }
  });

  return resp.data.apps ?? [];
};
