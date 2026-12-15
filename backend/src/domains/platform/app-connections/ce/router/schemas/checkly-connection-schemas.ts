import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { ChecklyConnectionMethod } from "../../models/providers/checkly/checkly-connection-constants";
import {
  ChecklyConnectionMethodSchema,
  ChecklyConnectionAccessTokenCredentialsSchema,
  ValidateChecklyConnectionCredentialsSchema
} from "../../models/providers/checkly/checkly-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseChecklyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Checkly)
});

export const SanitizedChecklyConnectionSchema = z.discriminatedUnion("method", [
  BaseChecklyConnectionSchema.extend({
    method: ChecklyConnectionMethodSchema,
    credentials: ChecklyConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Checkly]} (Access Token)` }))
]);

export const CreateChecklyConnectionSchema = ValidateChecklyConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Checkly)
);

export const UpdateChecklyConnectionSchema = z
  .object({
    credentials: ChecklyConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Checkly).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Checkly));

export const ChecklyConnectionListItemSchema = z
  .object({
    name: z.literal("Checkly"),
    app: z.literal(AppConnectionProvider.Checkly),
    methods: z.nativeEnum(ChecklyConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Checkly] }));
