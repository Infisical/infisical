import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { refineCredentialRotationMethod } from "../../models/credential-rotation/app-connection-credential-rotation-schemas";
import { AzureAppConfigurationConnectionMethod } from "../../models/providers/azure-app-configuration/azure-app-configuration-connection-enums";
import {
  AzureAppConfigurationConnectionOAuthInputCredentialsSchema,
  AzureAppConfigurationConnectionOAuthOutputCredentialsSchema,
  AzureAppConfigurationConnectionClientSecretInputCredentialsSchema,
  AzureAppConfigurationConnectionClientSecretOutputCredentialsSchema,
  AzureAppConfigurationConnectionManagedIdentityInputCredentialsSchema,
  AzureAppConfigurationConnectionManagedIdentityOutputCredentialsSchema,
  ValidateAzureAppConfigurationConnectionCredentialsSchema
} from "../../models/providers/azure-app-configuration/azure-app-configuration-connection-schemas";
import { AzureConnectionFederatedCredentialSchema } from "../../models/providers/shared-azure/azure-managed-identity-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const CreateAzureAppConfigurationConnectionSchema = ValidateAzureAppConfigurationConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.AzureAppConfiguration, {
    supportsCredentialRotation: true
  })
).superRefine(refineCredentialRotationMethod(AzureAppConfigurationConnectionMethod.ClientSecret));

export const UpdateAzureAppConfigurationConnectionSchema = z
  .object({
    credentials: z
      .union([
        AzureAppConfigurationConnectionOAuthInputCredentialsSchema,
        AzureAppConfigurationConnectionClientSecretInputCredentialsSchema,
        AzureAppConfigurationConnectionManagedIdentityInputCredentialsSchema
      ])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.AzureAppConfiguration).credentials)
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.AzureAppConfiguration, {
      supportsCredentialRotation: true
    })
  );

const BaseAzureAppConfigurationConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.AzureAppConfiguration)
});

export const SanitizedAzureAppConfigurationConnectionSchema = z.discriminatedUnion("method", [
  BaseAzureAppConfigurationConnectionSchema.extend({
    method: z.literal(AzureAppConfigurationConnectionMethod.OAuth),
    credentials: AzureAppConfigurationConnectionOAuthOutputCredentialsSchema.pick({
      tenantId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureAppConfiguration]} (OAuth)` })
  ),
  BaseAzureAppConfigurationConnectionSchema.extend({
    method: z.literal(AzureAppConfigurationConnectionMethod.ClientSecret),
    credentials: AzureAppConfigurationConnectionClientSecretOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureAppConfiguration]} (Client Secret)` })
  ),
  BaseAzureAppConfigurationConnectionSchema.extend({
    method: z.literal(AzureAppConfigurationConnectionMethod.ManagedIdentity),
    credentials: AzureAppConfigurationConnectionManagedIdentityOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true
    }).extend({
      federatedCredential: AzureConnectionFederatedCredentialSchema
    })
  }).describe(
    JSON.stringify({
      title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureAppConfiguration]} (Managed Identity)`
    })
  )
]);

export const AzureAppConfigurationConnectionListItemSchema = z
  .object({
    name: z.literal("Azure App Configuration"),
    app: z.literal(AppConnectionProvider.AzureAppConfiguration),
    methods: z.nativeEnum(AzureAppConfigurationConnectionMethod).array(),
    oauthClientId: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureAppConfiguration] }));
