import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { OpenRouterConnectionMethod } from "./open-router-connection-enums";

export const OpenRouterConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.OPEN_ROUTER.apiKey)
});

const BaseOpenRouterConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.OpenRouter)
});

export const OpenRouterConnectionSchema = BaseOpenRouterConnectionSchema.extend({
  method: z.literal(OpenRouterConnectionMethod.ApiKey),
  credentials: OpenRouterConnectionApiKeyCredentialsSchema
});

export const SanitizedOpenRouterConnectionSchema = z.discriminatedUnion("method", [
  BaseOpenRouterConnectionSchema.extend({
    method: z.literal(OpenRouterConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OpenRouter]} (API Key)` }))
]);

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

export const CreateOpenRouterConnectionSchema = ValidateOpenRouterConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.OpenRouter)
);

export const UpdateOpenRouterConnectionSchema = z
  .object({
    credentials: OpenRouterConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.OpenRouter).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.OpenRouter));

export const OpenRouterConnectionListItemSchema = z
  .object({
    name: z.literal("OpenRouter"),
    app: z.literal(AppConnectionProvider.OpenRouter),
    methods: z.nativeEnum(OpenRouterConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.OpenRouter] }));
