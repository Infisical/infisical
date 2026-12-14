import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { DopplerConnectionMethod } from "./doppler-connection-enums";

export const DopplerConnectionApiTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API token required").max(512, "API token cannot exceed 512 characters")
});

const BaseDopplerConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Doppler) });

export const DopplerConnectionSchema = BaseDopplerConnectionSchema.extend({
  method: z.literal(DopplerConnectionMethod.ApiToken),
  credentials: DopplerConnectionApiTokenCredentialsSchema
});

export const SanitizedDopplerConnectionSchema = z.discriminatedUnion("method", [
  BaseDopplerConnectionSchema.extend({
    method: z.literal(DopplerConnectionMethod.ApiToken),
    credentials: DopplerConnectionApiTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Doppler]} (API Token)` }))
]);

export const ValidateDopplerConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(DopplerConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Doppler).method),
    credentials: DopplerConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Doppler).credentials
    )
  })
]);

export const CreateDopplerConnectionSchema = ValidateDopplerConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Doppler)
);

export const UpdateDopplerConnectionSchema = z
  .object({
    credentials: DopplerConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Doppler).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Doppler));

export const DopplerConnectionListItemSchema = z
  .object({
    name: z.literal("Doppler"),
    app: z.literal(AppConnectionProvider.Doppler),
    methods: z.nativeEnum(DopplerConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Doppler] }));
