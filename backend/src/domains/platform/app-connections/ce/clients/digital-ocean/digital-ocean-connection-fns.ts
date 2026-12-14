import { AxiosError } from "axios";
import { z } from "zod";

/* eslint-disable no-await-in-loop */
import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DigitalOceanConnectionMethod } from "../../models/providers/digital-ocean/digital-ocean-connection-constants";
import { DigitalOceanConnectionListItemSchema } from "../../models/providers/digital-ocean/digital-ocean-connection-schemas";
import { TDigitalOceanConnectionConfig } from "../../models/providers/digital-ocean/digital-ocean-connection-types";
import { DigitalOceanAppPlatformPublicAPI } from "./digital-ocean-connection-public-client";

export const getDigitalOceanConnectionListItem = () => {
  return {
    name: "Digital Ocean" as z.infer<typeof DigitalOceanConnectionListItemSchema>["name"],
    app: AppConnectionProvider.DigitalOcean as const,
    methods: Object.values(DigitalOceanConnectionMethod)
  };
};

export const validateDigitalOceanConnectionCredentials = async (config: TDigitalOceanConnectionConfig) => {
  try {
    await DigitalOceanAppPlatformPublicAPI.healthcheck(config);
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
