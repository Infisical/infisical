import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { AzureClientSecretsConnectionMethod } from "./azure-client-secrets-connection-enums";

export const AzureClientSecretsConnectionOAuthInputCredentialsSchema = z.object({
  code: z.string().trim().min(1, "OAuth code required").describe(AppConnections.CREDENTIALS.AZURE_CLIENT_SECRETS.code),
  tenantId: z
    .string()
    .trim()
    .min(1, "Tenant ID required")
    .describe(AppConnections.CREDENTIALS.AZURE_CLIENT_SECRETS.tenantId)
});

export const AzureClientSecretsConnectionOAuthOutputCredentialsSchema = z.object({
  tenantId: z.string(),
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresAt: z.number()
});

export const AzureClientSecretsConnectionClientSecretInputCredentialsSchema = z.object({
  clientId: z
    .string()
    .uuid()
    .trim()
    .min(1, "Client ID required")
    .max(50, "Client ID must be at most 50 characters long")
    .describe(AppConnections.CREDENTIALS.AZURE_CLIENT_SECRETS.clientId),
  clientSecret: z
    .string()
    .trim()
    .min(1, "Client Secret required")
    .max(50, "Client Secret must be at most 50 characters long")
    .describe(AppConnections.CREDENTIALS.AZURE_CLIENT_SECRETS.clientSecret),
  tenantId: z
    .string()
    .uuid()
    .trim()
    .min(1, "Tenant ID required")
    .describe(AppConnections.CREDENTIALS.AZURE_CLIENT_SECRETS.tenantId),
  clientSecretKeyId: z
    .string()
    .uuid()
    .trim()
    .optional()
    .describe(AppConnections.CREDENTIALS.AZURE_CLIENT_SECRETS.clientSecretKeyId)
});

export const AzureClientSecretsConnectionCertificateInputCredentialsSchema = z.object({
  tenantId: z
    .string()
    .uuid()
    .trim()
    .min(1, "Tenant ID required")
    .describe(AppConnections.CREDENTIALS.AZURE_CLIENT_SECRETS.tenantId),
  clientId: z
    .string()
    .uuid()
    .trim()
    .min(1, "Client ID required")
    .describe(AppConnections.CREDENTIALS.AZURE_CLIENT_SECRETS.clientId),
  certificateBody: z
    .string()
    .trim()
    .min(1, "Certificate body required")
    .describe(AppConnections.CREDENTIALS.AZURE_CLIENT_SECRETS.certificateBody),
  privateKey: z
    .string()
    .trim()
    .min(1, "Private Key required")
    .describe(AppConnections.CREDENTIALS.AZURE_CLIENT_SECRETS.privateKey)
});

export const AzureClientSecretsConnectionClientSecretOutputCredentialsSchema = z.object({
  clientId: z.string(),
  clientSecret: z.string(),
  tenantId: z.string(),
  clientSecretKeyId: z.string().optional(),
  applicationObjectId: z.string().optional(),
  accessToken: z.string(),
  expiresAt: z.number()
});

export const AzureClientSecretsConnectionCertificateOutputCredentialsSchema = z.object({
  clientId: z.string(),
  tenantId: z.string(),
  certificateBody: z.string(),
  privateKey: z.string(),
  accessToken: z.string(),
  expiresAt: z.number()
});

export const AzureClientSecretsConnectionManagedIdentityInputCredentialsSchema = z.object({
  tenantId: z.string().uuid().trim().min(1, "Tenant ID required"),
  clientId: z.string().uuid().trim().min(1, "Client ID required")
});

export const AzureClientSecretsConnectionManagedIdentityOutputCredentialsSchema = z.object({
  tenantId: z.string(),
  clientId: z.string(),
  accessToken: z.string().optional(),
  expiresAt: z.number().optional()
});

export const ValidateAzureClientSecretsConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(AzureClientSecretsConnectionMethod.OAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureClientSecrets).method),
    credentials: AzureClientSecretsConnectionOAuthInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureClientSecrets).credentials
    )
  }),
  z.object({
    method: z
      .literal(AzureClientSecretsConnectionMethod.ClientSecret)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureClientSecrets).method),
    credentials: AzureClientSecretsConnectionClientSecretInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureClientSecrets).credentials
    )
  }),
  z.object({
    method: z
      .literal(AzureClientSecretsConnectionMethod.Certificate)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureClientSecrets).method),
    credentials: AzureClientSecretsConnectionCertificateInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureClientSecrets).credentials
    )
  }),
  z.object({
    method: z
      .literal(AzureClientSecretsConnectionMethod.ManagedIdentity)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureClientSecrets).method),
    credentials: AzureClientSecretsConnectionManagedIdentityInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureClientSecrets).credentials
    )
  })
]);

export const BaseAzureClientSecretsConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.AzureClientSecrets)
});

export const AzureClientSecretsConnectionSchema = z.intersection(
  BaseAzureClientSecretsConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(AzureClientSecretsConnectionMethod.OAuth),
      credentials: AzureClientSecretsConnectionOAuthOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(AzureClientSecretsConnectionMethod.ClientSecret),
      credentials: AzureClientSecretsConnectionClientSecretOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(AzureClientSecretsConnectionMethod.Certificate),
      credentials: AzureClientSecretsConnectionCertificateOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(AzureClientSecretsConnectionMethod.ManagedIdentity),
      credentials: AzureClientSecretsConnectionManagedIdentityOutputCredentialsSchema
    })
  ])
);
