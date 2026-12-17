import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { OpenAIConnectionMethod } from "./openai-connection-enums";

export const OpenAIConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.OPENAI.apiKey)
});

export const BaseOpenAIConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.OpenAI)
});

export const OpenAIConnectionSchema = BaseOpenAIConnectionSchema.extend({
  method: z.literal(OpenAIConnectionMethod.ApiKey),
  credentials: OpenAIConnectionApiKeyCredentialsSchema
});

export const ValidateOpenAIConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(OpenAIConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.OpenAI).method),
    credentials: OpenAIConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.OpenAI).credentials
    )
  })
]);
