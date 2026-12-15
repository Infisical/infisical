import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { CamundaConnectionMethod } from "../../models/providers/camunda/camunda-connection-enums";
import {
  CamundaConnectionClientCredentialsInputCredentialsSchema,
  CamundaConnectionClientCredentialsOutputCredentialsSchema,
  ValidateCamundaConnectionCredentialsSchema
} from "../../models/providers/camunda/camunda-connection-schema";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseCamundaConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Camunda) });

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
