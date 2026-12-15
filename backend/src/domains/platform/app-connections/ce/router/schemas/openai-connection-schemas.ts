import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { OpenAIConnectionMethod } from "../../models/providers/openai/openai-connection-enums";
import {
  OpenAIConnectionApiKeyCredentialsSchema,
  ValidateOpenAIConnectionCredentialsSchema
} from "../../models/providers/openai/openai-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseOpenAIConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.OpenAI) });

export const SanitizedOpenAIConnectionSchema = z.discriminatedUnion("method", [
  BaseOpenAIConnectionSchema.extend({
    method: z.literal(OpenAIConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OpenAI]} (API Key)` }))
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
