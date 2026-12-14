import { AxiosError } from "axios";

/* eslint-disable no-await-in-loop */
import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { RailwayConnectionMethod } from "../../models/providers/railway/railway-connection-constants";
import { TRailwayConnection, TRailwayConnectionConfig } from "../../models/providers/railway/railway-connection-types";
import { RailwayPublicAPI } from "./railway-connection-public-client";

export const getRailwayConnectionListItem = () => {
  return {
    name: "Railway" as const,
    app: AppConnectionProvider.Railway as const,
    methods: Object.values(RailwayConnectionMethod)
  };
};

export const validateRailwayConnectionCredentials = async (config: TRailwayConnectionConfig) => {
  const { credentials, method } = config;

  try {
    await RailwayPublicAPI.healthcheck({
      method,
      credentials
    });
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

  return credentials;
};

export const listRailwayProjects = async (appConnection: TRailwayConnection) => {
  const { credentials, method } = appConnection;

  try {
    return await RailwayPublicAPI.listProjects({
      method,
      credentials
    });
  } catch (error: unknown) {
    if (error instanceof AxiosError) {
      throw new RuleViolationError({
        message: `Failed to list projects: ${error.message || "Unknown error"}`
      });
    }

    if (isBadRequestError(error)) {
      throw error;
    }

    throw new RuleViolationError({
      message: "Unable to list projects",
      cause: error
    });
  }
};
