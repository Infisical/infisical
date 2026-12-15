import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { AzureADCSConnectionMethod } from "../../models/providers/azure-adcs/azure-adcs-connection-enums";
import {
  AzureADCSUsernamePasswordCredentialsSchema,
  ValidateAzureADCSConnectionCredentialsSchema
} from "../../models/providers/azure-adcs/azure-adcs-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseAzureADCSConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.AzureADCS)
});

export const SanitizedAzureADCSConnectionSchema = z.discriminatedUnion("method", [
  BaseAzureADCSConnectionSchema.extend({
    method: z.literal(AzureADCSConnectionMethod.UsernamePassword),
    credentials: AzureADCSUsernamePasswordCredentialsSchema.pick({
      username: true,
      adcsUrl: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureADCS]} (Username and Password)` })
  )
]);

export const CreateAzureADCSConnectionSchema = ValidateAzureADCSConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.AzureADCS)
);

export const UpdateAzureADCSConnectionSchema = z
  .object({
    credentials: AzureADCSUsernamePasswordCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.AzureADCS).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.AzureADCS));

export const AzureADCSConnectionListItemSchema = z
  .object({
    name: z.literal("Azure ADCS"),
    app: z.literal(AppConnectionProvider.AzureADCS),
    methods: z.nativeEnum(AzureADCSConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureADCS] }));
