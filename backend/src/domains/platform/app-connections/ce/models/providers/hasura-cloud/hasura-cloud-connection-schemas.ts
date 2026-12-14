import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { HasuraCloudConnectionMethod } from "./hasura-cloud-connection-enums";

export const HasuraCloudConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Access Token required")
    .describe(AppConnections.CREDENTIALS.HASURA_CLOUD.accessToken)
});

const BaseHasuraCloudConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.HasuraCloud)
});

export const HasuraCloudConnectionSchema = BaseHasuraCloudConnectionSchema.extend({
  method: z.literal(HasuraCloudConnectionMethod.AccessToken),
  credentials: HasuraCloudConnectionAccessTokenCredentialsSchema
});

export const SanitizedHasuraCloudConnectionSchema = z.discriminatedUnion("method", [
  BaseHasuraCloudConnectionSchema.extend({
    method: z.literal(HasuraCloudConnectionMethod.AccessToken),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.HasuraCloud]} (Access Token)` }))
]);

export const ValidateHasuraCloudConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(HasuraCloudConnectionMethod.AccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.HasuraCloud).method),
    credentials: HasuraCloudConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.HasuraCloud).credentials
    )
  })
]);

export const CreateHasuraCloudConnectionSchema = ValidateHasuraCloudConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.HasuraCloud)
);

export const UpdateHasuraCloudConnectionSchema = z
  .object({
    credentials: HasuraCloudConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.HasuraCloud).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.HasuraCloud));

export const HasuraCloudConnectionListItemSchema = z
  .object({
    name: z.literal("Hasura Cloud"),
    app: z.literal(AppConnectionProvider.HasuraCloud),
    methods: z.nativeEnum(HasuraCloudConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.HasuraCloud] }));
