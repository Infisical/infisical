import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { DevinConnectionMethod } from "./devin-connection-enums";

export const DevinConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z
    .string()
    .trim()
    .min(1, "API Key required")
    .max(1000)
    .startsWith("cog_", "API Key must start with 'cog_'")
    .describe(AppConnections.CREDENTIALS.DEVIN.apiKey)
});

const BaseDevinConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Devin) });

export const DevinConnectionSchema = BaseDevinConnectionSchema.extend({
  method: z.literal(DevinConnectionMethod.ApiKey),
  credentials: DevinConnectionApiKeyCredentialsSchema
});

export const SanitizedDevinConnectionSchema = z.discriminatedUnion("method", [
  BaseDevinConnectionSchema.extend({
    method: z.literal(DevinConnectionMethod.ApiKey),
    credentials: DevinConnectionApiKeyCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Devin]} (API Key)` }))
]);

export const ValidateDevinConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal(DevinConnectionMethod.ApiKey).describe(AppConnections.CREATE(AppConnectionProvider.Devin).method),
    credentials: DevinConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Devin).credentials
    )
  })
]);

export const CreateDevinConnectionSchema = ValidateDevinConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Devin)
);

export const UpdateDevinConnectionSchema = z
  .object({
    credentials: DevinConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Devin).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Devin));

export const DevinConnectionListItemSchema = z
  .object({
    name: z.literal("Devin"),
    app: z.literal(AppConnectionProvider.Devin),
    methods: z.nativeEnum(DevinConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Devin] }));
