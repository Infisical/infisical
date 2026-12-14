import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { ChecklyConnectionMethod } from "./checkly-connection-constants";

export const ChecklyConnectionMethodSchema = z
  .nativeEnum(ChecklyConnectionMethod)
  .describe(AppConnections.CREATE(AppConnectionProvider.Checkly).method);

export const ChecklyConnectionAccessTokenCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").max(255).describe(AppConnections.CREDENTIALS.CHECKLY.apiKey)
});

const BaseChecklyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Checkly)
});

export const ChecklyConnectionSchema = BaseChecklyConnectionSchema.extend({
  method: ChecklyConnectionMethodSchema,
  credentials: ChecklyConnectionAccessTokenCredentialsSchema
});

export const SanitizedChecklyConnectionSchema = z.discriminatedUnion("method", [
  BaseChecklyConnectionSchema.extend({
    method: ChecklyConnectionMethodSchema,
    credentials: ChecklyConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Checkly]} (Access Token)` }))
]);

export const ValidateChecklyConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: ChecklyConnectionMethodSchema,
    credentials: ChecklyConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Checkly).credentials
    )
  })
]);

export const CreateChecklyConnectionSchema = ValidateChecklyConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Checkly)
);

export const UpdateChecklyConnectionSchema = z
  .object({
    credentials: ChecklyConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Checkly).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Checkly));

export const ChecklyConnectionListItemSchema = z
  .object({
    name: z.literal("Checkly"),
    app: z.literal(AppConnectionProvider.Checkly),
    methods: z.nativeEnum(ChecklyConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Checkly] }));
