import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { OnaConnectionMethod } from "../../models/providers/ona/ona-connection-enums";
import {
  OnaConnectionPersonalAccessTokenCredentialsSchema,
  ValidateOnaConnectionCredentialsSchema
} from "../../models/providers/ona/ona-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseOnaConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Ona)
});

export const SanitizedOnaConnectionSchema = z.discriminatedUnion("method", [
  BaseOnaConnectionSchema.extend({
    method: z.literal(OnaConnectionMethod.PersonalAccessToken),
    credentials: OnaConnectionPersonalAccessTokenCredentialsSchema.pick({})
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Ona]} (Personal Access Token)` })
  )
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
