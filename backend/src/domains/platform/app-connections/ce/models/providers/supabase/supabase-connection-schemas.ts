import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { SupabaseConnectionMethod } from "./supabase-connection-constants";

export const SupabaseConnectionMethodSchema = z
  .nativeEnum(SupabaseConnectionMethod)
  .describe(AppConnections.CREATE(AppConnectionProvider.Supabase).method);

export const SupabaseConnectionAccessTokenCredentialsSchema = z.object({
  accessKey: z
    .string()
    .trim()
    .min(1, "Access Key required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.SUPABASE.accessKey),
  instanceUrl: z.string().trim().url().max(255).describe(AppConnections.CREDENTIALS.SUPABASE.instanceUrl).optional()
});

export const BaseSupabaseConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Supabase)
});

export const SupabaseConnectionSchema = BaseSupabaseConnectionSchema.extend({
  method: SupabaseConnectionMethodSchema,
  credentials: SupabaseConnectionAccessTokenCredentialsSchema
});

export const ValidateSupabaseConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: SupabaseConnectionMethodSchema,
    credentials: SupabaseConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Supabase).credentials
    )
  })
]);
