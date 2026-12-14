import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { GoDaddyConnectionMethod } from "./godaddy-connection-enums";

export const GoDaddyConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.GODADDY.apiKey),
  apiSecret: z.string().trim().min(1, "API Secret required").describe(AppConnections.CREDENTIALS.GODADDY.apiSecret)
});

const BaseGoDaddyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.GoDaddy)
});

export const GoDaddyConnectionSchema = BaseGoDaddyConnectionSchema.extend({
  method: z.literal(GoDaddyConnectionMethod.ApiKey),
  credentials: GoDaddyConnectionApiKeyCredentialsSchema
});

export const SanitizedGoDaddyConnectionSchema = z.discriminatedUnion("method", [
  BaseGoDaddyConnectionSchema.extend({
    method: z.literal(GoDaddyConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GoDaddy]} (API Key)` }))
]);

export const ValidateGoDaddyConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(GoDaddyConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.GoDaddy).method),
    credentials: GoDaddyConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.GoDaddy).credentials
    )
  })
]);

export const CreateGoDaddyConnectionSchema = ValidateGoDaddyConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.GoDaddy)
);

export const UpdateGoDaddyConnectionSchema = z
  .object({
    credentials: GoDaddyConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.GoDaddy).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.GoDaddy));

export const GoDaddyConnectionListItemSchema = z
  .object({
    name: z.literal("GoDaddy"),
    app: z.literal(AppConnectionProvider.GoDaddy),
    methods: z.nativeEnum(GoDaddyConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.GoDaddy] }));
