import { AxiosError } from "axios";

/* eslint-disable no-await-in-loop */
import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ChecklyConnectionMethod } from "../../models/providers/checkly/checkly-connection-constants";
import { TChecklyConnectionConfig } from "../../models/providers/checkly/checkly-connection-types";
import { ChecklyPublicAPI } from "./checkly-connection-public-client";

export const getChecklyConnectionListItem = () => {
  return {
    name: "Checkly" as const,
    app: AppConnectionProvider.Checkly as const,
    methods: Object.values(ChecklyConnectionMethod)
  };
};

export const validateChecklyConnectionCredentials = async (config: TChecklyConnectionConfig) => {
  try {
    await ChecklyPublicAPI.healthcheck(config);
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
