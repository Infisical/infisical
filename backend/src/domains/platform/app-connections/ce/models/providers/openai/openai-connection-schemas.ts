import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { OpenAIConnectionMethod } from "./openai-connection-enums";

export const OpenAIConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.OPENAI.apiKey)
});

const BaseOpenAIConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.OpenAI) });

export const OpenAIConnectionSchema = BaseOpenAIConnectionSchema.extend({
  method: z.literal(OpenAIConnectionMethod.ApiKey),
  credentials: OpenAIConnectionApiKeyCredentialsSchema
});

export const SanitizedOpenAIConnectionSchema = z.discriminatedUnion("method", [
  BaseOpenAIConnectionSchema.extend({
    method: z.literal(OpenAIConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OpenAI]} (API Key)` }))
]);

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

export const CreateOpenAIConnectionSchema = ValidateOpenAIConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.OpenAI)
);

export const UpdateOpenAIConnectionSchema = z
  .object({
    credentials: OpenAIConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.OpenAI).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.OpenAI));

export const OpenAIConnectionListItemSchema = z
  .object({
    name: z.literal("OpenAI"),
    app: z.literal(AppConnectionProvider.OpenAI),
    methods: z.nativeEnum(OpenAIConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.OpenAI] }));
