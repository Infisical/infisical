import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { OnePassConnectionMethod } from "./1password-connection-enums";

export const OnePassConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required").describe(AppConnections.CREDENTIALS.ONEPASS.apiToken),
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Connect Server instance URL")
    .min(1, "Instance URL required")
    .describe(AppConnections.CREDENTIALS.ONEPASS.instanceUrl)
});

const BaseOnePassConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.OnePass) });

export const OnePassConnectionSchema = BaseOnePassConnectionSchema.extend({
  method: z.literal(OnePassConnectionMethod.ApiToken),
  credentials: OnePassConnectionAccessTokenCredentialsSchema
});

export const SanitizedOnePassConnectionSchema = z.discriminatedUnion("method", [
  BaseOnePassConnectionSchema.extend({
    method: z.literal(OnePassConnectionMethod.ApiToken),
    credentials: OnePassConnectionAccessTokenCredentialsSchema.pick({
      instanceUrl: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OnePass]} (API Token)` }))
]);

export const ValidateOnePassConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(OnePassConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.OnePass).method),
    credentials: OnePassConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.OnePass).credentials
    )
  })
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
