import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { DevinConnectionMethod } from "./devin-connection-enums";

export const DevinConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z
    .string()
    .trim()
    .min(1, "API Key required")
    .max(1000)
    .startsWith("cog_", "API Key must start with 'cog_'")
    .describe(AppConnections.CREDENTIALS.DEVIN.apiKey)
});

export const BaseDevinConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Devin)
});

export const DevinConnectionSchema = BaseDevinConnectionSchema.extend({
  method: z.literal(DevinConnectionMethod.ApiKey),
  credentials: DevinConnectionApiKeyCredentialsSchema
});

export const ValidateDevinConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal(DevinConnectionMethod.ApiKey).describe(AppConnections.CREATE(AppConnectionProvider.Devin).method),
    credentials: DevinConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Devin).credentials
    )
  })
]);
