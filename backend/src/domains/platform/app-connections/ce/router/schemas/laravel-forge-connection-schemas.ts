import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { LaravelForgeConnectionMethod } from "../../models/providers/laravel-forge/laravel-forge-connection-enums";
import {
  LaravelForgeConnectionApiTokenCredentialsSchema,
  ValidateLaravelForgeConnectionCredentialsSchema
} from "../../models/providers/laravel-forge/laravel-forge-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseLaravelForgeConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.LaravelForge)
});

export const SanitizedLaravelForgeConnectionSchema = z.discriminatedUnion("method", [
  BaseLaravelForgeConnectionSchema.extend({
    method: z.literal(LaravelForgeConnectionMethod.ApiToken),
    credentials: LaravelForgeConnectionApiTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.LaravelForge]} (API Token)` }))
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
