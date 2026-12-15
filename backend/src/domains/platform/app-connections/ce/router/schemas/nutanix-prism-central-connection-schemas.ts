import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { NutanixPrismCentralConnectionMethod } from "../../models/providers/nutanix-prism-central/nutanix-prism-central-connection-enums";
import {
  NutanixPrismCentralApiKeyCredentialsSchema,
  NutanixPrismCentralBasicAuthCredentialsSchema,
  ValidateNutanixPrismCentralConnectionCredentialsSchema
} from "../../models/providers/nutanix-prism-central/nutanix-prism-central-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseNutanixPrismCentralConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.NutanixPrismCentral)
});

export const SanitizedNutanixPrismCentralConnectionSchema = z.discriminatedUnion("method", [
  BaseNutanixPrismCentralConnectionSchema.extend({
    method: z.literal(NutanixPrismCentralConnectionMethod.ApiKey),
    credentials: NutanixPrismCentralApiKeyCredentialsSchema.pick({
      hostname: true,
      port: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.NutanixPrismCentral]} (API Key)` })
  ),
  BaseNutanixPrismCentralConnectionSchema.extend({
    method: z.literal(NutanixPrismCentralConnectionMethod.BasicAuth),
    credentials: NutanixPrismCentralBasicAuthCredentialsSchema.pick({
      hostname: true,
      port: true,
      username: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.NutanixPrismCentral]} (Basic Auth)` })
  )
]);

export const CreateNutanixPrismCentralConnectionSchema = ValidateNutanixPrismCentralConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.NutanixPrismCentral, {
    supportsGateways: true
  })
);

export const UpdateNutanixPrismCentralConnectionSchema = z
  .object({
    credentials: z
      .union([NutanixPrismCentralApiKeyCredentialsSchema, NutanixPrismCentralBasicAuthCredentialsSchema])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.NutanixPrismCentral).credentials)
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.NutanixPrismCentral, {
      supportsGateways: true
    })
  );

export const NutanixPrismCentralConnectionListItemSchema = z
  .object({
    name: z.literal("Nutanix Prism Central"),
    app: z.literal(AppConnectionProvider.NutanixPrismCentral),
    methods: z.nativeEnum(NutanixPrismCentralConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.NutanixPrismCentral] }));
