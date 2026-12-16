import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { DigitalOceanConnectionMethod } from "./digital-ocean-connection-constants";

export const DigitalOceanConnectionMethodSchema = z
  .nativeEnum(DigitalOceanConnectionMethod)
  .describe(AppConnections.CREATE(AppConnectionProvider.DigitalOcean).method);

export const DigitalOceanConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z
    .string()
    .trim()
    .min(1, "API Token required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.DIGITAL_OCEAN_APP_PLATFORM.apiToken)
});

export const BaseDigitalOceanConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.DigitalOcean)
});

export const DigitalOceanConnectionSchema = BaseDigitalOceanConnectionSchema.extend({
  method: DigitalOceanConnectionMethodSchema,
  credentials: DigitalOceanConnectionAccessTokenCredentialsSchema
});

export const ValidateDigitalOceanConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: DigitalOceanConnectionMethodSchema,
    credentials: DigitalOceanConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.DigitalOcean).credentials
    )
  })
]);
