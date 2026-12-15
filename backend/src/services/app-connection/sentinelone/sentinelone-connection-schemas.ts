import z from "zod";

import { AppConnections } from "@app/lib/api-docs";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "@app/services/app-connection/app-connection-schemas";

import { APP_CONNECTION_NAME_MAP } from "../app-connection-maps";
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

const BaseSentinelOneConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnection.SentinelOne) });

export const SentinelOneConnectionSchema = BaseSentinelOneConnectionSchema.extend({
  method: z.literal(SentinelOneConnectionMethod.ApiToken),
  credentials: SentinelOneConnectionApiTokenCredentialsSchema
});

export const SanitizedSentinelOneConnectionSchema = z.discriminatedUnion("method", [
  BaseSentinelOneConnectionSchema.extend({
    method: z.literal(SentinelOneConnectionMethod.ApiToken),
    credentials: SentinelOneConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnection.SentinelOne]} (API Token)` }))
]);

export const ValidateSentinelOneConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(SentinelOneConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnection.SentinelOne).method),
    credentials: SentinelOneConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnection.SentinelOne).credentials
    )
  })
]);

export const CreateSentinelOneConnectionSchema = ValidateSentinelOneConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnection.SentinelOne)
);

export const UpdateSentinelOneConnectionSchema = z
  .object({
    credentials: SentinelOneConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnection.SentinelOne).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnection.SentinelOne));

export const SentinelOneConnectionListItemSchema = z
  .object({
    name: z.literal("SentinelOne"),
    app: z.literal(AppConnection.SentinelOne),
    methods: z.nativeEnum(SentinelOneConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnection.SentinelOne] }));
