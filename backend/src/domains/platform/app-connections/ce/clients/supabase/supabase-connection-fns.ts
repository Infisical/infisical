import { AxiosError } from "axios";

/* eslint-disable no-await-in-loop */
import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { SupabaseConnectionMethod } from "../../models/providers/supabase/supabase-connection-constants";
import {
  TSupabaseConnection,
  TSupabaseConnectionConfig
} from "../../models/providers/supabase/supabase-connection-types";
import { SupabasePublicAPI } from "./supabase-connection-public-client";

export const getSupabaseConnectionListItem = () => {
  return {
    name: "Supabase" as const,
    app: AppConnectionProvider.Supabase as const,
    methods: Object.values(SupabaseConnectionMethod)
  };
};

export const validateSupabaseConnectionCredentials = async (config: TSupabaseConnectionConfig) => {
  const { credentials } = config;

  try {
    await SupabasePublicAPI.healthcheck(config);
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

export const listSupabaseProjects = async (appConnection: TSupabaseConnection) => {
  try {
    return await SupabasePublicAPI.getProjects(appConnection);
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
