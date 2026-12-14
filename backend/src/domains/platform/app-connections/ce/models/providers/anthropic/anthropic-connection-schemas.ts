import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { AnthropicConnectionMethod } from "./anthropic-connection-enums";

export const AnthropicConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.ANTHROPIC.apiKey)
});

const BaseAnthropicConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Anthropic)
});

export const AnthropicConnectionSchema = BaseAnthropicConnectionSchema.extend({
  method: z.literal(AnthropicConnectionMethod.ApiKey),
  credentials: AnthropicConnectionApiKeyCredentialsSchema
});

export const SanitizedAnthropicConnectionSchema = z.discriminatedUnion("method", [
  BaseAnthropicConnectionSchema.extend({
    method: z.literal(AnthropicConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Anthropic]} (API Key)` }))
]);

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

export const CreateAnthropicConnectionSchema = ValidateAnthropicConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Anthropic)
);

export const UpdateAnthropicConnectionSchema = z
  .object({
    credentials: AnthropicConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Anthropic).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Anthropic));

export const AnthropicConnectionListItemSchema = z
  .object({
    name: z.literal("Anthropic"),
    app: z.literal(AppConnectionProvider.Anthropic),
    methods: z.nativeEnum(AnthropicConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Anthropic] }));
