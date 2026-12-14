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
import { AzureAppConfigurationConnectionMethod } from "./azure-app-configuration-connection-enums";

export const AzureAppConfigurationConnectionOAuthInputCredentialsSchema = z.object({
  code: z.string().trim().min(1, "OAuth code required"),
  tenantId: z.string().trim().optional()
});

export const AzureAppConfigurationConnectionOAuthOutputCredentialsSchema = z.object({
  tenantId: z.string().optional(),
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresAt: z.number()
});

export const AzureAppConfigurationConnectionClientSecretInputCredentialsSchema = z.object({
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

export const AzureAppConfigurationConnectionClientSecretOutputCredentialsSchema = z.object({
  clientId: z.string(),
  clientSecret: z.string(),
  tenantId: z.string(),
  clientSecretKeyId: z.string().optional(),
  accessToken: z.string(),
  expiresAt: z.number()
});

export const AzureAppConfigurationConnectionManagedIdentityInputCredentialsSchema = z.object({
  tenantId: z.string().uuid().trim().min(1, "Tenant ID required"),
  clientId: z.string().uuid().trim().min(1, "Client ID required")
});

export const AzureAppConfigurationConnectionManagedIdentityOutputCredentialsSchema = z.object({
  tenantId: z.string(),
  clientId: z.string(),
  accessToken: z.string().optional(),
  expiresAt: z.number().optional()
});

export const ValidateAzureAppConfigurationConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(AzureAppConfigurationConnectionMethod.OAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureAppConfiguration).method),
    credentials: AzureAppConfigurationConnectionOAuthInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureAppConfiguration).credentials
    )
  }),
  z.object({
    method: z
      .literal(AzureAppConfigurationConnectionMethod.ClientSecret)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureAppConfiguration).method),
    credentials: AzureAppConfigurationConnectionClientSecretInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureAppConfiguration).credentials
    )
  }),
  z.object({
    method: z
      .literal(AzureAppConfigurationConnectionMethod.ManagedIdentity)
      .describe(AppConnections.CREATE(AppConnectionProvider.AzureAppConfiguration).method),
    credentials: AzureAppConfigurationConnectionManagedIdentityInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.AzureAppConfiguration).credentials
    )
  })
]);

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

export const AzureAppConfigurationConnectionSchema = z.intersection(
  BaseAzureAppConfigurationConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(AzureAppConfigurationConnectionMethod.OAuth),
      credentials: AzureAppConfigurationConnectionOAuthOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(AzureAppConfigurationConnectionMethod.ClientSecret),
      credentials: AzureAppConfigurationConnectionClientSecretOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(AzureAppConfigurationConnectionMethod.ManagedIdentity),
      credentials: AzureAppConfigurationConnectionManagedIdentityOutputCredentialsSchema
    })
  ])
);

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
