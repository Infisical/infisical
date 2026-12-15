import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { SupabaseConnectionMethod } from "../../models/providers/supabase/supabase-connection-constants";
import {
  SupabaseConnectionMethodSchema,
  SupabaseConnectionAccessTokenCredentialsSchema,
  ValidateSupabaseConnectionCredentialsSchema
} from "../../models/providers/supabase/supabase-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseSupabaseConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Supabase)
});

export const SanitizedSupabaseConnectionSchema = z.discriminatedUnion("method", [
  BaseSupabaseConnectionSchema.extend({
    method: SupabaseConnectionMethodSchema,
    credentials: SupabaseConnectionAccessTokenCredentialsSchema.pick({
      instanceUrl: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Supabase]} (Access Token)` }))
]);

export const CreateSupabaseConnectionSchema = ValidateSupabaseConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Supabase)
);

export const UpdateSupabaseConnectionSchema = z
  .object({
    credentials: SupabaseConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Supabase).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Supabase));

export const SupabaseConnectionListItemSchema = z
  .object({
    name: z.literal("Supabase"),
    app: z.literal(AppConnectionProvider.Supabase),
    methods: z.nativeEnum(SupabaseConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Supabase] }));
