import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { DopplerConnectionMethod } from "./doppler-connection-enums";

export const DopplerConnectionApiTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API token required").max(512, "API token cannot exceed 512 characters")
});

export const BaseDopplerConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Doppler)
});

export const DopplerConnectionSchema = BaseDopplerConnectionSchema.extend({
  method: z.literal(DopplerConnectionMethod.ApiToken),
  credentials: DopplerConnectionApiTokenCredentialsSchema
});

export const ValidateDopplerConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(DopplerConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Doppler).method),
    credentials: DopplerConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Doppler).credentials
    )
  })
]);
