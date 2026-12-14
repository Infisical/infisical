import { AxiosError } from "axios";

/* eslint-disable no-await-in-loop */
import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { NetlifyConnectionMethod } from "../../models/providers/netlify/netlify-connection-constants";
import { TNetlifyConnectionConfig } from "../../models/providers/netlify/netlify-connection-types";
import { NetlifyPublicAPI } from "./netlify-connection-public-client";

export const getNetlifyConnectionListItem = () => {
  return {
    name: "Netlify" as const,
    app: AppConnectionProvider.Netlify as const,
    methods: Object.values(NetlifyConnectionMethod)
  };
};

export const validateNetlifyConnectionCredentials = async (config: TNetlifyConnectionConfig) => {
  try {
    await NetlifyPublicAPI.healthcheck(config);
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

  return config.credentials;
};
