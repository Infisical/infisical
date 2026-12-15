import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { OnePassConnectionMethod } from "../../models/providers/1password/1password-connection-enums";
import {
  OnePassConnectionAccessTokenCredentialsSchema,
  ValidateOnePassConnectionCredentialsSchema
} from "../../models/providers/1password/1password-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseOnePassConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.OnePass) });

export const SanitizedOnePassConnectionSchema = z.discriminatedUnion("method", [
  BaseOnePassConnectionSchema.extend({
    method: z.literal(OnePassConnectionMethod.ApiToken),
    credentials: OnePassConnectionAccessTokenCredentialsSchema.pick({
      instanceUrl: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OnePass]} (API Token)` }))
]);

export const CreateOnePassConnectionSchema = ValidateOnePassConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.OnePass)
);

export const UpdateOnePassConnectionSchema = z
  .object({
    credentials: OnePassConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.OnePass).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.OnePass));

export const OnePassConnectionListItemSchema = z
  .object({
    name: z.literal("1Password"),
    app: z.literal(AppConnectionProvider.OnePass),
    methods: z.nativeEnum(OnePassConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.OnePass] }));
