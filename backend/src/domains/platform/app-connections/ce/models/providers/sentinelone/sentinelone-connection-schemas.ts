import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { SentinelOneConnectionMethod } from "./sentinelone-connection-enums";

export const SentinelOneConnectionApiTokenCredentialsSchema = z.object({
  instanceUrl: z
    .string()
    .trim()
    .url("Enter the console URL, like https://usea1-acme.sentinelone.net")
    .max(512)
    .refine((value) => value.startsWith("https://"), "The console URL must use https")
    .describe(AppConnections.CREDENTIALS.SENTINEL_ONE.instanceUrl),
  apiToken: z
    .string()
    .trim()
    .min(1, "API token required")
    .max(4096, "API token cannot exceed 4096 characters")
    .describe(AppConnections.CREDENTIALS.SENTINEL_ONE.apiToken)
});

const BaseSentinelOneConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.SentinelOne)
});

export const SentinelOneConnectionSchema = BaseSentinelOneConnectionSchema.extend({
  method: z.literal(SentinelOneConnectionMethod.ApiToken),
  credentials: SentinelOneConnectionApiTokenCredentialsSchema
});

export const SanitizedSentinelOneConnectionSchema = z.discriminatedUnion("method", [
  BaseSentinelOneConnectionSchema.extend({
    method: z.literal(SentinelOneConnectionMethod.ApiToken),
    credentials: SentinelOneConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.SentinelOne]} (API Token)` }))
]);

export const ValidateSentinelOneConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(SentinelOneConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.SentinelOne).method),
    credentials: SentinelOneConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.SentinelOne).credentials
    )
  })
]);

export const CreateSentinelOneConnectionSchema = ValidateSentinelOneConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.SentinelOne)
);

export const UpdateSentinelOneConnectionSchema = z
  .object({
    credentials: SentinelOneConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.SentinelOne).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.SentinelOne));

export const SentinelOneConnectionListItemSchema = z
  .object({
    name: z.literal("SentinelOne"),
    app: z.literal(AppConnectionProvider.SentinelOne),
    methods: z.nativeEnum(SentinelOneConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.SentinelOne] }));
