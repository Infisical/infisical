import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { AnthropicConnectionMethod } from "../../models/providers/anthropic/anthropic-connection-enums";
import {
  AnthropicConnectionApiKeyCredentialsSchema,
  ValidateAnthropicConnectionCredentialsSchema
} from "../../models/providers/anthropic/anthropic-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseAnthropicConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Anthropic)
});

export const SanitizedAnthropicConnectionSchema = z.discriminatedUnion("method", [
  BaseAnthropicConnectionSchema.extend({
    method: z.literal(AnthropicConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Anthropic]} (API Key)` }))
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
