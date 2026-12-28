import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BaseRundeckConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Rundeck)
});

export const RundeckConnectionSchema = z.discriminatedUnion("method", [
  BaseRundeckConnectionSchema.extend({
    method: z.literal(RundeckConnectionMethod.ApiToken),
    credentials: RundeckConnectionApiTokenCredentialsSchema
  })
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
