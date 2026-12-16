import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { OpenRouterConnectionMethod } from "./open-router-connection-enums";

export const OpenRouterConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.OPEN_ROUTER.apiKey)
});

export const BaseOpenRouterConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.OpenRouter)
});

export const OpenRouterConnectionSchema = BaseOpenRouterConnectionSchema.extend({
  method: z.literal(OpenRouterConnectionMethod.ApiKey),
  credentials: OpenRouterConnectionApiKeyCredentialsSchema
});

export const ValidateOpenRouterConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(OpenRouterConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.OpenRouter).method),
    credentials: OpenRouterConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.OpenRouter).credentials
    )
  })
]);
