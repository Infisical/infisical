import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { GoDaddyConnectionMethod } from "./godaddy-connection-enums";

export const GoDaddyConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.GODADDY.apiKey),
  apiSecret: z.string().trim().min(1, "API Secret required").describe(AppConnections.CREDENTIALS.GODADDY.apiSecret)
});

export const BaseGoDaddyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.GoDaddy)
});

export const GoDaddyConnectionSchema = BaseGoDaddyConnectionSchema.extend({
  method: z.literal(GoDaddyConnectionMethod.ApiKey),
  credentials: GoDaddyConnectionApiKeyCredentialsSchema
});

export const ValidateGoDaddyConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(GoDaddyConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.GoDaddy).method),
    credentials: GoDaddyConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.GoDaddy).credentials
    )
  })
]);
