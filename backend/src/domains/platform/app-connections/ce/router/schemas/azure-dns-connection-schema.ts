import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { refineCredentialRotationMethod } from "../../models/credential-rotation/app-connection-credential-rotation-schemas";
import { AzureDnsConnectionMethod } from "../../models/providers/azure-dns/azure-dns-connection-enums";
import {
  AzureDnsConnectionClientSecretCredentialsSchema,
  AzureDnsConnectionManagedIdentityCredentialsSchema,
  ValidateAzureDnsConnectionCredentialsSchema
} from "../../models/providers/azure-dns/azure-dns-connection-schema";
import { AzureConnectionFederatedCredentialSchema } from "../../models/providers/shared-azure/azure-managed-identity-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseAzureDnsConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.AzureDNS)
});

export const SanitizedAzureDnsConnectionSchema = z.discriminatedUnion("method", [
  BaseAzureDnsConnectionSchema.extend({
    method: z.literal(AzureDnsConnectionMethod.ClientSecret),
    credentials: AzureDnsConnectionClientSecretCredentialsSchema.pick({ tenantId: true, subscriptionId: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureDNS]} (Client Secret)` })),
  BaseAzureDnsConnectionSchema.extend({
    method: z.literal(AzureDnsConnectionMethod.ManagedIdentity),
    credentials: AzureDnsConnectionManagedIdentityCredentialsSchema.extend({
      federatedCredential: AzureConnectionFederatedCredentialSchema
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureDNS]} (Managed Identity)` })
  )
]);

export const CreateAzureDnsConnectionSchema = ValidateAzureDnsConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.AzureDNS, {
    supportsCredentialRotation: true
  })
).superRefine(refineCredentialRotationMethod(AzureDnsConnectionMethod.ClientSecret));

export const UpdateAzureDnsConnectionSchema = z
  .object({
    credentials: z
      .union([AzureDnsConnectionClientSecretCredentialsSchema, AzureDnsConnectionManagedIdentityCredentialsSchema])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.AzureDNS).credentials)
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.AzureDNS, {
      supportsCredentialRotation: true
    })
  );

export const AzureDnsConnectionListItemSchema = z
  .object({
    name: z.literal("Azure DNS"),
    app: z.literal(AppConnectionProvider.AzureDNS),
    methods: z.nativeEnum(AzureDnsConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureDNS] }));
