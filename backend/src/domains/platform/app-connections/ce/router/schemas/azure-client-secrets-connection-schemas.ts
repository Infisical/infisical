import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { refineCredentialRotationMethod } from "../../models/credential-rotation/app-connection-credential-rotation-schemas";
import { AzureClientSecretsConnectionMethod } from "../../models/providers/azure-client-secrets/azure-client-secrets-connection-enums";
import {
  AzureClientSecretsConnectionOAuthInputCredentialsSchema,
  AzureClientSecretsConnectionOAuthOutputCredentialsSchema,
  AzureClientSecretsConnectionClientSecretInputCredentialsSchema,
  AzureClientSecretsConnectionCertificateInputCredentialsSchema,
  AzureClientSecretsConnectionClientSecretOutputCredentialsSchema,
  AzureClientSecretsConnectionCertificateOutputCredentialsSchema,
  AzureClientSecretsConnectionManagedIdentityInputCredentialsSchema,
  AzureClientSecretsConnectionManagedIdentityOutputCredentialsSchema,
  ValidateAzureClientSecretsConnectionCredentialsSchema
} from "../../models/providers/azure-client-secrets/azure-client-secrets-connection-schemas";
import { AzureConnectionFederatedCredentialSchema } from "../../models/providers/shared-azure/azure-managed-identity-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const CreateAzureClientSecretsConnectionSchema = ValidateAzureClientSecretsConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.AzureClientSecrets, { supportsCredentialRotation: true })
).superRefine(refineCredentialRotationMethod(AzureClientSecretsConnectionMethod.ClientSecret));

export const UpdateAzureClientSecretsConnectionSchema = z
  .object({
    credentials: z
      .union([
        AzureClientSecretsConnectionOAuthInputCredentialsSchema,
        AzureClientSecretsConnectionClientSecretInputCredentialsSchema,
        AzureClientSecretsConnectionCertificateInputCredentialsSchema,
        AzureClientSecretsConnectionManagedIdentityInputCredentialsSchema
      ])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.AzureClientSecrets).credentials)
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.AzureClientSecrets, {
      supportsCredentialRotation: true
    })
  );

const BaseAzureClientSecretsConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.AzureClientSecrets)
});

export const SanitizedAzureClientSecretsConnectionSchema = z.discriminatedUnion("method", [
  BaseAzureClientSecretsConnectionSchema.extend({
    method: z.literal(AzureClientSecretsConnectionMethod.OAuth),
    credentials: AzureClientSecretsConnectionOAuthOutputCredentialsSchema.pick({
      tenantId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureClientSecrets]} (OAuth)` })
  ),
  BaseAzureClientSecretsConnectionSchema.extend({
    method: z.literal(AzureClientSecretsConnectionMethod.ClientSecret),
    credentials: AzureClientSecretsConnectionClientSecretOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureClientSecrets]} (Client Secret)` })
  ),
  BaseAzureClientSecretsConnectionSchema.extend({
    method: z.literal(AzureClientSecretsConnectionMethod.Certificate),
    credentials: AzureClientSecretsConnectionCertificateOutputCredentialsSchema.pick({
      tenantId: true,
      clientId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureClientSecrets]} (Certificate)` })
  ),
  BaseAzureClientSecretsConnectionSchema.extend({
    method: z.literal(AzureClientSecretsConnectionMethod.ManagedIdentity),
    credentials: AzureClientSecretsConnectionManagedIdentityOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true
    }).extend({
      federatedCredential: AzureConnectionFederatedCredentialSchema
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureClientSecrets]} (Managed Identity)` })
  )
]);

export const AzureClientSecretsConnectionListItemSchema = z
  .object({
    name: z.literal("Azure Client Secrets"),
    app: z.literal(AppConnectionProvider.AzureClientSecrets),
    methods: z.nativeEnum(AzureClientSecretsConnectionMethod).array(),
    oauthClientId: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureClientSecrets] }));
