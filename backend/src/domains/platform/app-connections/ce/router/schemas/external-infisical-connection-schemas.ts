import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { ExternalInfisicalConnectionMethod } from "../../models/providers/external-infisical/external-infisical-connection-enums";
import {
  ExternalInfisicalConnectionMachineIdentityCredentialsSchema,
  ValidateExternalInfisicalConnectionCredentialsSchema,
  BaseExternalInfisicalConnectionSchema
} from "../../models/providers/external-infisical/external-infisical-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const SanitizedExternalInfisicalConnectionSchema = z.discriminatedUnion("method", [
  BaseExternalInfisicalConnectionSchema.extend({
    method: z.literal(ExternalInfisicalConnectionMethod.MachineIdentityUniversalAuth),
    credentials: ExternalInfisicalConnectionMachineIdentityCredentialsSchema.pick({
      instanceUrl: true,
      machineIdentityClientId: true
    })
  }).describe(
    JSON.stringify({
      title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.ExternalInfisical]} (Machine Identity - Universal Auth)`
    })
  )
]);

export const CreateExternalInfisicalConnectionSchema = ValidateExternalInfisicalConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.ExternalInfisical)
);

export const UpdateExternalInfisicalConnectionSchema = z
  .object({
    credentials: ExternalInfisicalConnectionMachineIdentityCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.ExternalInfisical).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.ExternalInfisical));

export const ExternalInfisicalConnectionListItemSchema = z
  .object({
    name: z.literal("Infisical"),
    app: z.literal(AppConnectionProvider.ExternalInfisical),
    methods: z.nativeEnum(ExternalInfisicalConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.ExternalInfisical] }));
