import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { Cloud66ConnectionMethod } from "./cloud-66-connection-enums";

export const Cloud66ConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Personal Access Token required")
    .describe(AppConnections.CREDENTIALS.CLOUD66.accessToken)
});

export const BaseCloud66ConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Cloud66)
});

export const Cloud66ConnectionSchema = BaseCloud66ConnectionSchema.extend({
  method: z.literal(Cloud66ConnectionMethod.AccessToken),
  credentials: Cloud66ConnectionAccessTokenCredentialsSchema
});

export const ValidateCloud66ConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(Cloud66ConnectionMethod.AccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Cloud66).method),
    credentials: Cloud66ConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Cloud66).credentials
    )
  })
]);
