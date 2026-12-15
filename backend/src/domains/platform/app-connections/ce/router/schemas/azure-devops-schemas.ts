import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { refineCredentialRotationMethod } from "../../models/credential-rotation/app-connection-credential-rotation-schemas";
import { AzureDevOpsConnectionMethod } from "../../models/providers/azure-devops/azure-devops-enums";
import {
  AzureDevOpsConnectionOAuthInputCredentialsSchema,
  AzureDevOpsConnectionOAuthOutputCredentialsSchema,
  AzureDevOpsConnectionAccessTokenInputCredentialsSchema,
  AzureDevOpsConnectionAccessTokenOutputCredentialsSchema,
  AzureDevOpsConnectionClientSecretInputCredentialsSchema,
  AzureDevOpsConnectionClientSecretOutputCredentialsSchema,
  AzureDevOpsConnectionManagedIdentityInputCredentialsSchema,
  AzureDevOpsConnectionManagedIdentityOutputCredentialsSchema,
  ValidateAzureDevOpsConnectionCredentialsSchema
} from "../../models/providers/azure-devops/azure-devops-schemas";
import { AzureConnectionFederatedCredentialSchema } from "../../models/providers/shared-azure/azure-managed-identity-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const CreateAzureDevOpsConnectionSchema = ValidateAzureDevOpsConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.AzureDevOps, {
    supportsCredentialRotation: true
  })
).superRefine(refineCredentialRotationMethod(AzureDevOpsConnectionMethod.ClientSecret));

export const UpdateAzureDevOpsConnectionSchema = z
  .object({
    credentials: z
      .union([
        AzureDevOpsConnectionOAuthInputCredentialsSchema,
        AzureDevOpsConnectionAccessTokenInputCredentialsSchema,
        AzureDevOpsConnectionClientSecretInputCredentialsSchema,
        AzureDevOpsConnectionManagedIdentityInputCredentialsSchema
      ])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.AzureDevOps).credentials)
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.AzureDevOps, {
      supportsCredentialRotation: true
    })
  );

const BaseAzureDevOpsConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.AzureDevOps)
});

export const SanitizedAzureDevOpsConnectionSchema = z.discriminatedUnion("method", [
  BaseAzureDevOpsConnectionSchema.extend({
    method: z.literal(AzureDevOpsConnectionMethod.OAuth),
    credentials: AzureDevOpsConnectionOAuthOutputCredentialsSchema.pick({
      tenantId: true,
      orgName: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureDevOps]} (OAuth)` })),
  BaseAzureDevOpsConnectionSchema.extend({
    method: z.literal(AzureDevOpsConnectionMethod.AccessToken),
    credentials: AzureDevOpsConnectionAccessTokenOutputCredentialsSchema.pick({
      orgName: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureDevOps]} (Access Token)` })
  ),
  BaseAzureDevOpsConnectionSchema.extend({
    method: z.literal(AzureDevOpsConnectionMethod.ClientSecret),
    credentials: AzureDevOpsConnectionClientSecretOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true,
      orgName: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureDevOps]} (Client Secret)` })
  ),
  BaseAzureDevOpsConnectionSchema.extend({
    method: z.literal(AzureDevOpsConnectionMethod.ManagedIdentity),
    credentials: AzureDevOpsConnectionManagedIdentityOutputCredentialsSchema.pick({
      clientId: true,
      tenantId: true,
      orgName: true
    }).extend({
      federatedCredential: AzureConnectionFederatedCredentialSchema
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureDevOps]} (Managed Identity)` })
  )
]);

export const AzureDevOpsConnectionListItemSchema = z
  .object({
    name: z.literal("Azure DevOps"),
    app: z.literal(AppConnectionProvider.AzureDevOps),
    methods: z.nativeEnum(AzureDevOpsConnectionMethod).array(),
    oauthClientId: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.AzureDevOps] }));
