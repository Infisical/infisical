import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { OnaConnectionMethod } from "./ona-connection-enums";

export const OnaConnectionPersonalAccessTokenCredentialsSchema = z.object({
  personalAccessToken: z
    .string()
    .trim()
    .min(1, "Personal Access Token required")
    .describe(AppConnections.CREDENTIALS.ONA.personalAccessToken)
});

const BaseOnaConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Ona)
});

export const OnaConnectionSchema = BaseOnaConnectionSchema.extend({
  method: z.literal(OnaConnectionMethod.PersonalAccessToken),
  credentials: OnaConnectionPersonalAccessTokenCredentialsSchema
});

export const SanitizedOnaConnectionSchema = z.discriminatedUnion("method", [
  BaseOnaConnectionSchema.extend({
    method: z.literal(OnaConnectionMethod.PersonalAccessToken),
    credentials: OnaConnectionPersonalAccessTokenCredentialsSchema.pick({})
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Ona]} (Personal Access Token)` })
  )
]);

export const ValidateOnaConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(OnaConnectionMethod.PersonalAccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Ona).method),
    credentials: OnaConnectionPersonalAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Ona).credentials
    )
  })
]);

export const CreateOnaConnectionSchema = ValidateOnaConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Ona)
);

export const UpdateOnaConnectionSchema = z
  .object({
    credentials: OnaConnectionPersonalAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Ona).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Ona));

export const OnaConnectionListItemSchema = z
  .object({
    name: z.literal("Ona"),
    app: z.literal(AppConnectionProvider.Ona),
    methods: z.nativeEnum(OnaConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Ona] }));
