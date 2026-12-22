import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { HasuraCloudConnectionMethod } from "./hasura-cloud-connection-enums";

export const HasuraCloudConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Access Token required")
    .describe(AppConnections.CREDENTIALS.HASURA_CLOUD.accessToken)
});

export const BaseHasuraCloudConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.HasuraCloud)
});

export const HasuraCloudConnectionSchema = BaseHasuraCloudConnectionSchema.extend({
  method: z.literal(HasuraCloudConnectionMethod.AccessToken),
  credentials: HasuraCloudConnectionAccessTokenCredentialsSchema
});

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
