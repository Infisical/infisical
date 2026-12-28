import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { AnthropicConnectionMethod } from "./anthropic-connection-enums";

export const AnthropicConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.ANTHROPIC.apiKey)
});

export const BaseAnthropicConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Anthropic)
});

export const AnthropicConnectionSchema = BaseAnthropicConnectionSchema.extend({
  method: z.literal(AnthropicConnectionMethod.ApiKey),
  credentials: AnthropicConnectionApiKeyCredentialsSchema
});

export const ValidateAnthropicConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(AnthropicConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.Anthropic).method),
    credentials: AnthropicConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Anthropic).credentials
    )
  })
]);
