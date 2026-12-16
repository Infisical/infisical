import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { HCVaultConnectionMethod } from "./hc-vault-connection-enums";

const InstanceUrlSchema = z
  .string()
  .trim()
  .min(1, "Instance URL required")
  .url("Invalid Instance URL")
  .describe(AppConnections.CREDENTIALS.HC_VAULT.instanceUrl);

const NamespaceSchema = z.string().trim().optional().describe(AppConnections.CREDENTIALS.HC_VAULT.namespace);

export const HCVaultConnectionAccessTokenCredentialsSchema = z.object({
  instanceUrl: InstanceUrlSchema,
  namespace: NamespaceSchema,
  accessToken: z
    .string()
    .trim()
    .min(1, "Access Token required")
    .describe(AppConnections.CREDENTIALS.HC_VAULT.accessToken)
});

export const HCVaultConnectionAppRoleCredentialsSchema = z.object({
  instanceUrl: InstanceUrlSchema,
  namespace: NamespaceSchema,
  roleId: z.string().trim().min(1, "Role ID required").describe(AppConnections.CREDENTIALS.HC_VAULT.roleId),
  secretId: z.string().trim().min(1, "Secret ID required").describe(AppConnections.CREDENTIALS.HC_VAULT.secretId)
});

export const BaseHCVaultConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.HCVault)
});

export const HCVaultConnectionSchema = z.intersection(
  BaseHCVaultConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(HCVaultConnectionMethod.AccessToken),
      credentials: HCVaultConnectionAccessTokenCredentialsSchema
    }),
    z.object({
      method: z.literal(HCVaultConnectionMethod.AppRole),
      credentials: HCVaultConnectionAppRoleCredentialsSchema
    })
  ])
);

export const ValidateHCVaultConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(HCVaultConnectionMethod.AccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.HCVault).method),
    credentials: HCVaultConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.HCVault).credentials
    )
  }),
  z.object({
    method: z
      .literal(HCVaultConnectionMethod.AppRole)
      .describe(AppConnections.CREATE(AppConnectionProvider.HCVault).method),
    credentials: HCVaultConnectionAppRoleCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.HCVault).credentials
    )
  })
]);
