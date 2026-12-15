import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { OpenRouterConnectionMethod } from "../../models/providers/open-router/open-router-connection-enums";
import {
  OpenRouterConnectionApiKeyCredentialsSchema,
  ValidateOpenRouterConnectionCredentialsSchema
} from "../../models/providers/open-router/open-router-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseOpenRouterConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.OpenRouter)
});

export const SanitizedOpenRouterConnectionSchema = z.discriminatedUnion("method", [
  BaseOpenRouterConnectionSchema.extend({
    method: z.literal(OpenRouterConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OpenRouter]} (API Key)` }))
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
