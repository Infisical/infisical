import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { AzureBlobStorageConnectionMethod } from "../../models/providers/azure-blob-storage/azure-blob-storage-connection-enums";
import {
  AzureBlobStorageConnectionClientSecretCredentialsSchema,
  AzureBlobStorageConnectionAccessKeyCredentialsSchema,
  ValidateAzureBlobStorageConnectionCredentialsSchema
} from "../../models/providers/azure-blob-storage/azure-blob-storage-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseAzureBlobStorageConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.AzureBlobStorage)
});

export const SanitizedAzureBlobStorageConnectionSchema = z.discriminatedUnion("method", [
  BaseAzureBlobStorageConnectionSchema.extend({
    method: z.literal(AzureBlobStorageConnectionMethod.ClientSecret),
    credentials: AzureBlobStorageConnectionClientSecretCredentialsSchema.pick({
      accountName: true,
      tenantId: true,
      clientId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureBlobStorage]} (Client Secret)` })
  ),
  BaseAzureBlobStorageConnectionSchema.extend({
    method: z.literal(AzureBlobStorageConnectionMethod.AccessKey),
    credentials: AzureBlobStorageConnectionAccessKeyCredentialsSchema.pick({ accountName: true })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureBlobStorage]} (Access Key)` })
  )
]);

export const CreateAzureBlobStorageConnectionSchema = ValidateAzureBlobStorageConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.AzureBlobStorage)
);

export const UpdateAzureBlobStorageConnectionSchema = z
  .object({
    credentials: z
      .union([
        AzureBlobStorageConnectionClientSecretCredentialsSchema,
        AzureBlobStorageConnectionAccessKeyCredentialsSchema
      ])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.AzureBlobStorage).credentials)
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.AzureBlobStorage));

export const AzureBlobStorageConnectionListItemSchema = z
  .object({
    name: z.literal("Azure Blob Storage"),
    app: z.literal(AppConnectionProvider.AzureBlobStorage),
    methods: z.nativeEnum(AzureBlobStorageConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureBlobStorage] }));
