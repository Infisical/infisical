import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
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

const BaseLiteLLMConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.LiteLLM) });

export const LiteLLMConnectionSchema = BaseLiteLLMConnectionSchema.extend({
  method: z.literal(LiteLLMConnectionMethod.ApiKey),
  credentials: LiteLLMConnectionApiKeyCredentialsSchema
});

export const SanitizedLiteLLMConnectionSchema = z.discriminatedUnion("method", [
  BaseLiteLLMConnectionSchema.extend({
    method: z.literal(LiteLLMConnectionMethod.ApiKey),
    credentials: LiteLLMConnectionApiKeyCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.LiteLLM]} (API Key)` }))
]);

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

export const CreateLiteLLMConnectionSchema = ValidateLiteLLMConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.LiteLLM)
);

export const UpdateLiteLLMConnectionSchema = z
  .object({
    credentials: LiteLLMConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.LiteLLM).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.LiteLLM));

export const LiteLLMConnectionListItemSchema = z
  .object({
    name: z.literal("LiteLLM"),
    app: z.literal(AppConnectionProvider.LiteLLM),
    methods: z.nativeEnum(LiteLLMConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.LiteLLM] }));
