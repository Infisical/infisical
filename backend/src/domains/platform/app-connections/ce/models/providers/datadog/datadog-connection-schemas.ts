import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { DatadogConnectionMethod } from "./datadog-connection-enums";

export const DatadogConnectionApiKeyCredentialsSchema = z.object({
  url: z
    .string()
    .trim()
    .url("Invalid Datadog URL")
    .min(1, "URL required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.DATADOG.url),
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.DATADOG.apiKey),
  applicationKey: z
    .string()
    .trim()
    .min(1, "Application Key required")
    .describe(AppConnections.CREDENTIALS.DATADOG.applicationKey)
});

export const DatadogConnectionTokenCredentialsSchema = DatadogConnectionApiKeyCredentialsSchema.pick({
  url: true
}).extend({
  token: z.string().trim().min(1, "Token required").describe(AppConnections.CREDENTIALS.DATADOG.token)
});

const BaseDatadogConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Datadog)
});

export const DatadogConnectionSchema = z.discriminatedUnion("method", [
  BaseDatadogConnectionSchema.extend({
    method: z.literal(DatadogConnectionMethod.Token),
    credentials: DatadogConnectionTokenCredentialsSchema
  }),
  BaseDatadogConnectionSchema.extend({
    method: z.literal(DatadogConnectionMethod.ApiKey),
    credentials: DatadogConnectionApiKeyCredentialsSchema
  })
]);

export const SanitizedDatadogConnectionSchema = z.discriminatedUnion("method", [
  BaseDatadogConnectionSchema.extend({
    method: z.literal(DatadogConnectionMethod.Token),
    credentials: DatadogConnectionTokenCredentialsSchema.pick({ url: true })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Datadog]} (Service Access Token)` })
  ),
  BaseDatadogConnectionSchema.extend({
    method: z.literal(DatadogConnectionMethod.ApiKey),
    credentials: DatadogConnectionApiKeyCredentialsSchema.pick({ url: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Datadog]} (Application Keys)` }))
]);

export const ValidateDatadogConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(DatadogConnectionMethod.Token)
      .describe(AppConnections.CREATE(AppConnectionProvider.Datadog).method),
    credentials: DatadogConnectionTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Datadog).credentials
    )
  }),
  z.object({
    method: z
      .literal(DatadogConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.Datadog).method),
    credentials: DatadogConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Datadog).credentials
    )
  })
]);

export const CreateDatadogConnectionSchema = ValidateDatadogConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Datadog)
);

export const UpdateDatadogConnectionSchema = z
  .object({
    credentials: z
      .union([DatadogConnectionApiKeyCredentialsSchema, DatadogConnectionTokenCredentialsSchema])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.Datadog).credentials)
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Datadog));

export const DatadogConnectionListItemSchema = z
  .object({
    name: z.literal("Datadog"),
    app: z.literal(AppConnectionProvider.Datadog),
    methods: z.nativeEnum(DatadogConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Datadog] }));
