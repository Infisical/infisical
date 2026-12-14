import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { RundeckConnectionMethod } from "./rundeck-connection-enums";

export const RundeckConnectionApiTokenCredentialsSchema = z.object({
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Instance URL")
    .min(1, "Instance URL required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.RUNDECK.instanceUrl),
  apiToken: z.string().trim().min(1, "API token required").describe(AppConnections.CREDENTIALS.RUNDECK.apiToken)
});

const BaseRundeckConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Rundeck)
});

export const RundeckConnectionSchema = z.discriminatedUnion("method", [
  BaseRundeckConnectionSchema.extend({
    method: z.literal(RundeckConnectionMethod.ApiToken),
    credentials: RundeckConnectionApiTokenCredentialsSchema
  })
]);

export const SanitizedRundeckConnectionSchema = z.discriminatedUnion("method", [
  BaseRundeckConnectionSchema.extend({
    method: z.literal(RundeckConnectionMethod.ApiToken),
    credentials: RundeckConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Rundeck]} (API Token)` }))
]);

export const ValidateRundeckConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(RundeckConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Rundeck).method),
    credentials: RundeckConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Rundeck).credentials
    )
  })
]);

export const CreateRundeckConnectionSchema = ValidateRundeckConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Rundeck)
);

export const UpdateRundeckConnectionSchema = z
  .object({
    credentials: RundeckConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Rundeck).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Rundeck));

export const RundeckConnectionListItemSchema = z
  .object({
    name: z.literal("Rundeck"),
    app: z.literal(AppConnectionProvider.Rundeck),
    methods: z.nativeEnum(RundeckConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Rundeck] }));
