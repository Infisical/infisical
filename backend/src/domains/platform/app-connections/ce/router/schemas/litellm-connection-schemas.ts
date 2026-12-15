import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { LiteLLMConnectionMethod } from "../../models/providers/litellm/litellm-connection-enums";
import {
  LiteLLMConnectionApiKeyCredentialsSchema,
  ValidateLiteLLMConnectionCredentialsSchema
} from "../../models/providers/litellm/litellm-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseLiteLLMConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.LiteLLM) });

export const SanitizedLiteLLMConnectionSchema = z.discriminatedUnion("method", [
  BaseLiteLLMConnectionSchema.extend({
    method: z.literal(LiteLLMConnectionMethod.ApiKey),
    credentials: LiteLLMConnectionApiKeyCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.LiteLLM]} (API Key)` }))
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
