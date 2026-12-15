import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { refineCredentialRotationMethod } from "../../models/credential-rotation/app-connection-credential-rotation-schemas";
import { AzureEntraIdConnectionMethod } from "../../models/providers/azure-entra-id/azure-entra-id-connection-enums";
import {
  AzureEntraIdConnectionClientSecretInputCredentialsSchema,
  AzureEntraIdConnectionClientSecretOutputCredentialsSchema,
  AzureEntraIdConnectionManagedIdentityInputCredentialsSchema,
  AzureEntraIdConnectionManagedIdentityOutputCredentialsSchema,
  ValidateAzureEntraIdConnectionCredentialsSchema
} from "../../models/providers/azure-entra-id/azure-entra-id-connection-schemas";
import { AzureConnectionFederatedCredentialSchema } from "../../models/providers/shared-azure/azure-managed-identity-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const CreateAzureEntraIdConnectionSchema = ValidateAzureEntraIdConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.AzureEntraId, {
    supportsCredentialRotation: true
  })
).superRefine(refineCredentialRotationMethod(AzureEntraIdConnectionMethod.ClientSecret));

export const UpdateAzureEntraIdConnectionSchema = z
  .object({
    credentials: z
      .union([
        AzureEntraIdConnectionClientSecretInputCredentialsSchema,
        AzureEntraIdConnectionManagedIdentityInputCredentialsSchema
      ])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.AzureEntraId).credentials)
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.AzureEntraId, {
      supportsCredentialRotation: true
    })
  );

const BaseAzureEntraIdConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.AzureEntraId)
});

export const SanitizedAzureEntraIdConnectionSchema = z.discriminatedUnion("method", [
  BaseAzureEntraIdConnectionSchema.extend({
    method: z.literal(AzureEntraIdConnectionMethod.ClientSecret),
    credentials: AzureEntraIdConnectionClientSecretOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureEntraId]} (Client Secret)` })
  ),
  BaseAzureEntraIdConnectionSchema.extend({
    method: z.literal(AzureEntraIdConnectionMethod.ManagedIdentity),
    credentials: AzureEntraIdConnectionManagedIdentityOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true
    }).extend({
      federatedCredential: AzureConnectionFederatedCredentialSchema
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureEntraId]} (Managed Identity)` })
  )
]);

export const AzureEntraIdConnectionListItemSchema = z
  .object({
    name: z.literal("Azure Entra ID"),
    app: z.literal(AppConnectionProvider.AzureEntraId),
    methods: z.nativeEnum(AzureEntraIdConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureEntraId] }));
