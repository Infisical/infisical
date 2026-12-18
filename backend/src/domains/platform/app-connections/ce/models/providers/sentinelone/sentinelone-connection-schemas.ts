import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BaseSentinelOneConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.SentinelOne)
});

export const SentinelOneConnectionSchema = BaseSentinelOneConnectionSchema.extend({
  method: z.literal(SentinelOneConnectionMethod.ApiToken),
  credentials: SentinelOneConnectionApiTokenCredentialsSchema
});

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
