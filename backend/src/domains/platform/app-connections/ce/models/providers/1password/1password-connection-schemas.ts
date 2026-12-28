import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { OnePassConnectionMethod } from "./1password-connection-enums";

export const OnePassConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required").describe(AppConnections.CREDENTIALS.ONEPASS.apiToken),
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Connect Server instance URL")
    .min(1, "Instance URL required")
    .describe(AppConnections.CREDENTIALS.ONEPASS.instanceUrl)
});

export const BaseOnePassConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.OnePass)
});

export const OnePassConnectionSchema = BaseOnePassConnectionSchema.extend({
  method: z.literal(OnePassConnectionMethod.ApiToken),
  credentials: OnePassConnectionAccessTokenCredentialsSchema
});

export const ValidateOnePassConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(OnePassConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.OnePass).method),
    credentials: OnePassConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.OnePass).credentials
    )
  })
]);
