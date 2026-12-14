import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { LaravelForgeConnectionMethod } from "./laravel-forge-connection-enums";

export const LaravelForgeConnectionApiTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API token required").describe(AppConnections.CREDENTIALS.LARAVEL_FORGE.apiToken)
});

const BaseLaravelForgeConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.LaravelForge)
});

export const LaravelForgeConnectionSchema = BaseLaravelForgeConnectionSchema.extend({
  method: z.literal(LaravelForgeConnectionMethod.ApiToken),
  credentials: LaravelForgeConnectionApiTokenCredentialsSchema
});

export const SanitizedLaravelForgeConnectionSchema = z.discriminatedUnion("method", [
  BaseLaravelForgeConnectionSchema.extend({
    method: z.literal(LaravelForgeConnectionMethod.ApiToken),
    credentials: LaravelForgeConnectionApiTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.LaravelForge]} (API Token)` }))
]);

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

export const CreateLaravelForgeConnectionSchema = ValidateLaravelForgeConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.LaravelForge)
);

export const UpdateLaravelForgeConnectionSchema = z
  .object({
    credentials: LaravelForgeConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.LaravelForge).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.LaravelForge));

export const LaravelForgeConnectionListItemSchema = z
  .object({
    name: z.literal("Laravel Forge"),
    app: z.literal(AppConnectionProvider.LaravelForge),
    methods: z.nativeEnum(LaravelForgeConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.LaravelForge] }));
