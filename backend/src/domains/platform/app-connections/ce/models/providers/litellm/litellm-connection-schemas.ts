import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { LiteLLMConnectionMethod } from "./litellm-connection-enums";

export const LiteLLMConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.LITELLM.apiKey),
  instanceUrl: z
    .string()
    .trim()
    .min(1, "Instance URL required")
    .url("Invalid Instance URL")
    .describe(AppConnections.CREDENTIALS.LITELLM.instanceUrl)
});

export const BaseLiteLLMConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.LiteLLM)
});

export const LiteLLMConnectionSchema = BaseLiteLLMConnectionSchema.extend({
  method: z.literal(LiteLLMConnectionMethod.ApiKey),
  credentials: LiteLLMConnectionApiKeyCredentialsSchema
});

export const ValidateLiteLLMConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(LiteLLMConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.LiteLLM).method),
    credentials: LiteLLMConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.LiteLLM).credentials
    )
  })
]);
