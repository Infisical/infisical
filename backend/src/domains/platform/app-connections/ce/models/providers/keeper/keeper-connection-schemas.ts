import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { KeeperConnectionMethod } from "./keeper-connection-enums";

export const KeeperConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z
    .string()
    .trim()
    .min(1, "API Key required")
    .max(500, "API Key cannot exceed 500 characters")
    .describe(AppConnections.CREDENTIALS.KEEPER.apiKey),
  instanceUrl: z
    .string()
    .trim()
    .min(1, "Instance URL required")
    .max(255, "Instance URL cannot exceed 255 characters")
    .url("Invalid Instance URL")
    .describe(AppConnections.CREDENTIALS.KEEPER.instanceUrl)
});

export const BaseKeeperConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Keeper)
});

export const KeeperConnectionSchema = BaseKeeperConnectionSchema.extend({
  method: z.literal(KeeperConnectionMethod.ApiKey),
  credentials: KeeperConnectionApiKeyCredentialsSchema
});

export const ValidateKeeperConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(KeeperConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.Keeper).method),
    credentials: KeeperConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Keeper).credentials
    )
  })
]);
