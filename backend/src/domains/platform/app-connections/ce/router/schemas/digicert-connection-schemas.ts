import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { DigiCertConnectionMethod } from "../../models/providers/digicert/digicert-connection-enums";
import {
  DigiCertConnectionApiKeyCredentialsSchema,
  ValidateDigiCertConnectionCredentialsSchema
} from "../../models/providers/digicert/digicert-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseDigiCertConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.DigiCert)
});

export const SanitizedDigiCertConnectionSchema = z.discriminatedUnion("method", [
  BaseDigiCertConnectionSchema.extend({
    method: z.literal(DigiCertConnectionMethod.ApiKey),
    credentials: DigiCertConnectionApiKeyCredentialsSchema.pick({ region: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.DigiCert]} (API Key)` }))
]);

export const CreateDigiCertConnectionSchema = ValidateDigiCertConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.DigiCert)
);

export const UpdateDigiCertConnectionSchema = z
  .object({
    credentials: DigiCertConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.DigiCert).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.DigiCert));

export const DigiCertConnectionListItemSchema = z
  .object({
    name: z.literal("DigiCert"),
    app: z.literal(AppConnectionProvider.DigiCert),
    methods: z.nativeEnum(DigiCertConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.DigiCert] }));
