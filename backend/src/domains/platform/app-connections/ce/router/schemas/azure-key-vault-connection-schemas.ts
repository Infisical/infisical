import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { refineCredentialRotationMethod } from "../../models/credential-rotation/app-connection-credential-rotation-schemas";
import { AzureKeyVaultConnectionMethod } from "../../models/providers/azure-key-vault/azure-key-vault-connection-enums";
import {
  AzureKeyVaultConnectionOAuthInputCredentialsSchema,
  AzureKeyVaultConnectionOAuthOutputCredentialsSchema,
  AzureKeyVaultConnectionClientSecretInputCredentialsSchema,
  AzureKeyVaultConnectionClientSecretOutputCredentialsSchema,
  AzureKeyVaultConnectionCertificateInputCredentialsSchema,
  AzureKeyVaultConnectionCertificateOutputCredentialsSchema,
  AzureKeyVaultConnectionManagedIdentityInputCredentialsSchema,
  AzureKeyVaultConnectionManagedIdentityOutputCredentialsSchema,
  ValidateAzureKeyVaultConnectionCredentialsSchema
} from "../../models/providers/azure-key-vault/azure-key-vault-connection-schemas";
import { AzureConnectionFederatedCredentialSchema } from "../../models/providers/shared-azure/azure-managed-identity-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const CreateAzureKeyVaultConnectionSchema = ValidateAzureKeyVaultConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.AzureKeyVault, {
    supportsCredentialRotation: true,
    supportsGateways: true
  })
).superRefine(refineCredentialRotationMethod(AzureKeyVaultConnectionMethod.ClientSecret));

export const UpdateAzureKeyVaultConnectionSchema = z
  .object({
    credentials: z
      .union([
        AzureKeyVaultConnectionOAuthInputCredentialsSchema,
        AzureKeyVaultConnectionClientSecretInputCredentialsSchema,
        AzureKeyVaultConnectionCertificateInputCredentialsSchema,
        AzureKeyVaultConnectionManagedIdentityInputCredentialsSchema
      ])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.AzureKeyVault).credentials)
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.AzureKeyVault, {
      supportsCredentialRotation: true,
      supportsGateways: true
    })
  );

const BaseAzureKeyVaultConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.AzureKeyVault)
});

export const SanitizedAzureKeyVaultConnectionSchema = z.discriminatedUnion("method", [
  BaseAzureKeyVaultConnectionSchema.extend({
    method: z.literal(AzureKeyVaultConnectionMethod.OAuth),
    credentials: AzureKeyVaultConnectionOAuthOutputCredentialsSchema.pick({
      tenantId: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureKeyVault]} (OAuth)` })),
  BaseAzureKeyVaultConnectionSchema.extend({
    method: z.literal(AzureKeyVaultConnectionMethod.ClientSecret),
    credentials: AzureKeyVaultConnectionClientSecretOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureKeyVault]} (Client Secret)` })
  ),
  BaseAzureKeyVaultConnectionSchema.extend({
    method: z.literal(AzureKeyVaultConnectionMethod.Certificate),
    credentials: AzureKeyVaultConnectionCertificateOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureKeyVault]} (Certificate)` })
  ),
  BaseAzureKeyVaultConnectionSchema.extend({
    method: z.literal(AzureKeyVaultConnectionMethod.ManagedIdentity),
    credentials: AzureKeyVaultConnectionManagedIdentityOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true
    }).extend({
      federatedCredential: AzureConnectionFederatedCredentialSchema
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureKeyVault]} (Managed Identity)` })
  )
]);

export const AzureKeyVaultConnectionListItemSchema = z
  .object({
    name: z.literal("Azure Key Vault"),
    app: z.literal(AppConnectionProvider.AzureKeyVault),
    methods: z.nativeEnum(AzureKeyVaultConnectionMethod).array(),
    oauthClientId: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureKeyVault] }));
