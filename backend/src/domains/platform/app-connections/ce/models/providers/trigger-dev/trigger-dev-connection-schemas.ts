import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { TriggerDevConnectionMethod } from "./trigger-dev-connection-enums";

export const TriggerDevConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").max(255).describe(AppConnections.CREDENTIALS.TRIGGER_DEV.apiKey),
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid instance URL")
    .max(255)
    .optional()
    .describe(AppConnections.CREDENTIALS.TRIGGER_DEV.instanceUrl)
});

export const BaseTriggerDevConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.TriggerDev)
});

export const TriggerDevConnectionSchema = BaseTriggerDevConnectionSchema.extend({
  method: z.literal(TriggerDevConnectionMethod.ApiKey),
  credentials: TriggerDevConnectionApiKeyCredentialsSchema
});

export const ValidateTriggerDevConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(TriggerDevConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.TriggerDev).method),
    credentials: TriggerDevConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.TriggerDev).credentials
    )
  })
]);
