import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { AzureEntraIdConnectionMethod } from "./azure-entra-id-connection-enums";

export const AzureEntraIdConnectionClientSecretInputCredentialsSchema = z.object({
  clientId: z
    .string()
    .uuid()
    .trim()
    .min(1, "Client ID required")
    .max(50, "Client ID must be at most 50 characters long"),
  clientSecret: z.string().trim().min(1, "Client Secret required"),
  tenantId: z.string().uuid().trim().min(1, "Tenant ID required"),
  clientSecretKeyId: z
    .string()
    .uuid()
    .trim()
    .optional()
    .describe(
      "The Key ID of the client secret in Azure AD. Required when enabling credential rotation so the original secret can be revoked."
    )
});

export const AzureEntraIdConnectionClientSecretOutputCredentialsSchema = z.object({
  clientId: z.string(),
  clientSecret: z.string(),
  tenantId: z.string(),
  clientSecretKeyId: z.string().optional(),
  accessToken: z.string(),
  expiresAt: z.number()
});

export const AzureEntraIdConnectionManagedIdentityInputCredentialsSchema = z.object({
  tenantId: z.string().uuid().trim().min(1, "Tenant ID required"),
  clientId: z.string().uuid().trim().min(1, "Client ID required")
});

export const AzureEntraIdConnectionManagedIdentityOutputCredentialsSchema = z.object({
  tenantId: z.string(),
  clientId: z.string(),
  accessToken: z.string().optional(),
  expiresAt: z.number().optional()
});

export const ValidateAzureEntraIdConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(AzureEntraIdConnectionMethod.ClientSecret)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureEntraId).method),
    credentials: AzureEntraIdConnectionClientSecretInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureEntraId).credentials
    )
  }),
  z.object({
    method: z
      .literal(AzureEntraIdConnectionMethod.ManagedIdentity)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureEntraId).method),
    credentials: AzureEntraIdConnectionManagedIdentityInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureEntraId).credentials
    )
  })
]);

export const BaseAzureEntraIdConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.AzureEntraId)
});

export const AzureEntraIdConnectionSchema = z.intersection(
  BaseAzureEntraIdConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(AzureEntraIdConnectionMethod.ClientSecret),
      credentials: AzureEntraIdConnectionClientSecretOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(AzureEntraIdConnectionMethod.ManagedIdentity),
      credentials: AzureEntraIdConnectionManagedIdentityOutputCredentialsSchema
    })
  ])
);
