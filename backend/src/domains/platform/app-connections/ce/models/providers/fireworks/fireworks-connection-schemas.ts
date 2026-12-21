import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { FireworksConnectionMethod } from "./fireworks-connection-enums";

export const FireworksConnectionApiKeyCredentialsSchema = z.object({
  accountId: z
    .string()
    .trim()
    .min(1, "Account ID required")
    .regex(/^[a-zA-Z0-9_-]+$/, "Account ID contains invalid characters")
    .describe(AppConnections.CREDENTIALS.FIREWORKS.accountId),
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.FIREWORKS.apiKey)
});

export const BaseFireworksConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Fireworks)
});

export const FireworksConnectionSchema = BaseFireworksConnectionSchema.extend({
  method: z.literal(FireworksConnectionMethod.ApiKey),
  credentials: FireworksConnectionApiKeyCredentialsSchema
});

export const ValidateFireworksConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(FireworksConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.Fireworks).method),
    credentials: FireworksConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Fireworks).credentials
    )
  })
]);
