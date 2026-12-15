import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { GoDaddyConnectionMethod } from "../../models/providers/godaddy/godaddy-connection-enums";
import {
  GoDaddyConnectionApiKeyCredentialsSchema,
  ValidateGoDaddyConnectionCredentialsSchema
} from "../../models/providers/godaddy/godaddy-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseGoDaddyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.GoDaddy)
});

export const SanitizedGoDaddyConnectionSchema = z.discriminatedUnion("method", [
  BaseGoDaddyConnectionSchema.extend({
    method: z.literal(GoDaddyConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GoDaddy]} (API Key)` }))
]);

export const CreateGoDaddyConnectionSchema = ValidateGoDaddyConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.GoDaddy)
);

export const UpdateGoDaddyConnectionSchema = z
  .object({
    credentials: GoDaddyConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.GoDaddy).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.GoDaddy));

export const GoDaddyConnectionListItemSchema = z
  .object({
    name: z.literal("GoDaddy"),
    app: z.literal(AppConnectionProvider.GoDaddy),
    methods: z.nativeEnum(GoDaddyConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.GoDaddy] }));
