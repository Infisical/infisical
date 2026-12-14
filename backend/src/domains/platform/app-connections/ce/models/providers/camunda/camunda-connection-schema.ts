import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { CamundaConnectionMethod } from "./camunda-connection-enums";

const BaseCamundaConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Camunda) });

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

export const SanitizedCamundaConnectionSchema = z.discriminatedUnion("method", [
  BaseCamundaConnectionSchema.extend({
    method: z.literal(CamundaConnectionMethod.ClientCredentials),
    credentials: CamundaConnectionClientCredentialsOutputCredentialsSchema.pick({
      clientId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Camunda]} (Client Credentials)` })
  )
]);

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

export const CreateCamundaConnectionSchema = ValidateCamundaConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Camunda)
);

export const UpdateCamundaConnectionSchema = z
  .object({
    credentials: CamundaConnectionClientCredentialsInputCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Camunda).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Camunda));

export const CamundaConnectionListItemSchema = z
  .object({
    name: z.literal("Camunda"),
    app: z.literal(AppConnectionProvider.Camunda),
    methods: z.nativeEnum(CamundaConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Camunda] }));
