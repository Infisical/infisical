import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { LaravelForgeConnectionMethod } from "./laravel-forge-connection-enums";

export const LaravelForgeConnectionApiTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API token required").describe(AppConnections.CREDENTIALS.LARAVEL_FORGE.apiToken)
});

export const BaseLaravelForgeConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.LaravelForge)
});

export const LaravelForgeConnectionSchema = BaseLaravelForgeConnectionSchema.extend({
  method: z.literal(LaravelForgeConnectionMethod.ApiToken),
  credentials: LaravelForgeConnectionApiTokenCredentialsSchema
});

export const ValidateLaravelForgeConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(LaravelForgeConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.LaravelForge).method),
    credentials: LaravelForgeConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.LaravelForge).credentials
    )
  })
]);
