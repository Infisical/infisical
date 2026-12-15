import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { DatadogConnectionMethod } from "../../models/providers/datadog/datadog-connection-enums";
import {
  DatadogConnectionApiKeyCredentialsSchema,
  DatadogConnectionTokenCredentialsSchema,
  ValidateDatadogConnectionCredentialsSchema
} from "../../models/providers/datadog/datadog-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseDatadogConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Datadog)
});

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
