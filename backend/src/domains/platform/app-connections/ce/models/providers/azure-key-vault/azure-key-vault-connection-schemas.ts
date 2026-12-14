import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { refineCredentialRotationMethod } from "../../credential-rotation/app-connection-credential-rotation-schemas";
import { AzureConnectionFederatedCredentialSchema } from "../shared-azure/azure-managed-identity-schemas";
import { AzureKeyVaultConnectionMethod } from "./azure-key-vault-connection-enums";

export const AzureKeyVaultConnectionOAuthInputCredentialsSchema = z.object({
  code: z.string().trim().min(1, "OAuth code required"),
  tenantId: z.string().trim().optional()
});

export const AzureKeyVaultConnectionOAuthOutputCredentialsSchema = z.object({
  tenantId: z.string().optional(),
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresAt: z.number()
});

export const AzureKeyVaultConnectionClientSecretInputCredentialsSchema = z.object({
  clientId: z
    .string()
    .uuid()
    .trim()
    .min(1, "Client ID required")
    .max(50, "Client ID must be at most 50 characters long"),
  clientSecret: z
    .string()
    .trim()
    .min(1, "Client Secret required")
    .max(50, "Client Secret must be at most 50 characters long"),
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

export const AzureKeyVaultConnectionClientSecretOutputCredentialsSchema = z.object({
  clientId: z.string(),
  clientSecret: z.string(),
  tenantId: z.string(),
  clientSecretKeyId: z.string().optional(),
  accessToken: z.string(),
  expiresAt: z.number()
});

export const AzureKeyVaultConnectionCertificateInputCredentialsSchema = z.object({
  tenantId: z.string().uuid().trim().min(1, "Tenant ID required"),
  clientId: z.string().uuid().trim().min(1, "Client ID required"),
  certificateBody: z.string().trim().min(1, "Certificate body required"),
  privateKey: z.string().trim().min(1, "Private Key required")
});

export const AzureKeyVaultConnectionCertificateOutputCredentialsSchema = z.object({
  clientId: z.string(),
  tenantId: z.string(),
  certificateBody: z.string(),
  privateKey: z.string(),
  accessToken: z.string(),
  expiresAt: z.number()
});

export const AzureKeyVaultConnectionManagedIdentityInputCredentialsSchema = z.object({
  tenantId: z.string().uuid().trim().min(1, "Tenant ID required"),
  clientId: z.string().uuid().trim().min(1, "Client ID required")
});

export const AzureKeyVaultConnectionManagedIdentityOutputCredentialsSchema = z.object({
  tenantId: z.string(),
  clientId: z.string(),
  accessToken: z.string().optional(),
  expiresAt: z.number().optional()
});

export const ValidateAzureKeyVaultConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(AzureKeyVaultConnectionMethod.OAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureKeyVault).method),
    credentials: AzureKeyVaultConnectionOAuthInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureKeyVault).credentials
    )
  }),
  z.object({
    method: z
      .literal(AzureKeyVaultConnectionMethod.ClientSecret)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureKeyVault).method),
    credentials: AzureKeyVaultConnectionClientSecretInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureKeyVault).credentials
    )
  }),
  z.object({
    method: z
      .literal(AzureKeyVaultConnectionMethod.Certificate)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureKeyVault).method),
    credentials: AzureKeyVaultConnectionCertificateInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureKeyVault).credentials
    )
  }),
  z.object({
    method: z
      .literal(AzureKeyVaultConnectionMethod.ManagedIdentity)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureKeyVault).method),
    credentials: AzureKeyVaultConnectionManagedIdentityInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureKeyVault).credentials
    )
  })
]);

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

export const AzureKeyVaultConnectionSchema = z.intersection(
  BaseAzureKeyVaultConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(AzureKeyVaultConnectionMethod.OAuth),
      credentials: AzureKeyVaultConnectionOAuthOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(AzureKeyVaultConnectionMethod.ClientSecret),
      credentials: AzureKeyVaultConnectionClientSecretOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(AzureKeyVaultConnectionMethod.Certificate),
      credentials: AzureKeyVaultConnectionCertificateOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(AzureKeyVaultConnectionMethod.ManagedIdentity),
      credentials: AzureKeyVaultConnectionManagedIdentityOutputCredentialsSchema
    })
  ])
);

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
