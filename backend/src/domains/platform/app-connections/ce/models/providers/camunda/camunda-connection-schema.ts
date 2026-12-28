import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { CamundaConnectionMethod } from "./camunda-connection-enums";

export const BaseCamundaConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Camunda)
});

export const CamundaConnectionClientCredentialsInputCredentialsSchema = z.object({
  clientId: z.string().trim().min(1, "Client ID required").describe(AppConnections.CREDENTIALS.CAMUNDA.clientId),
  clientSecret: z
    .string()
    .trim()
    .min(1, "Client Secret required")
    .describe(AppConnections.CREDENTIALS.CAMUNDA.clientSecret)
});

export const CamundaConnectionClientCredentialsOutputCredentialsSchema = z
  .object({
    accessToken: z.string(),
    expiresAt: z.number()
  })
  .merge(CamundaConnectionClientCredentialsInputCredentialsSchema);

export const CamundaConnectionSchema = z.intersection(
  BaseCamundaConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(CamundaConnectionMethod.ClientCredentials),
      credentials: CamundaConnectionClientCredentialsOutputCredentialsSchema
    })
  ])
);

export const ValidateCamundaConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(CamundaConnectionMethod.ClientCredentials)
      .describe(AppConnections.CREATE(AppConnectionProvider.Camunda).method),
    credentials: CamundaConnectionClientCredentialsInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Camunda).credentials
    )
  })
]);
