import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { HasuraCloudConnectionMethod } from "../../models/providers/hasura-cloud/hasura-cloud-connection-enums";
import {
  HasuraCloudConnectionAccessTokenCredentialsSchema,
  ValidateHasuraCloudConnectionCredentialsSchema,
  BaseHasuraCloudConnectionSchema
} from "../../models/providers/hasura-cloud/hasura-cloud-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const SanitizedHasuraCloudConnectionSchema = z.discriminatedUnion("method", [
  BaseHasuraCloudConnectionSchema.extend({
    method: z.literal(HasuraCloudConnectionMethod.AccessToken),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.HasuraCloud]} (Access Token)` }))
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
