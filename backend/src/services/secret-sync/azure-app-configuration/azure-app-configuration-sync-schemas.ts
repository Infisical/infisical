import { z } from "zod";

import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSyncs } from "@app/lib/api-docs";
import { isValidAzureAppConfigurationUrl } from "@app/lib/validator";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import {
  BaseSecretSyncSchema,
  GenericCreateSecretSyncFieldsSchema,
  GenericUpdateSecretSyncFieldsSchema
} from "@app/services/secret-sync/secret-sync-schemas";
import { TSyncOptionsConfig } from "@app/services/secret-sync/secret-sync-types";

import { SECRET_SYNC_NAME_MAP } from "../secret-sync-maps";

const AzureAppConfigurationSyncDestinationConfigSchema = z.object({
  configurationUrl: z
    .string()
    .min(1, "App Configuration URL required")
    .describe(SecretSyncs.DESTINATION_CONFIG.AZURE_APP_CONFIGURATION.configurationUrl),
  label: z.string().optional().describe(SecretSyncs.DESTINATION_CONFIG.AZURE_APP_CONFIGURATION.label)
});

// inputs only, so syncs saved before this check still load
const AzureAppConfigurationSyncDestinationConfigInputSchema = AzureAppConfigurationSyncDestinationConfigSchema.extend({
  configurationUrl: z
    .string()
    .trim()
    .max(255)
    .refine(isValidAzureAppConfigurationUrl, {
      message: "App Configuration URL must be a valid Azure App Configuration URL (https://<store-name>.azconfig.io)"
    })
    .describe(SecretSyncs.DESTINATION_CONFIG.AZURE_APP_CONFIGURATION.configurationUrl)
});

const AzureAppConfigurationSyncOptionsConfig: TSyncOptionsConfig = { canImportSecrets: true };

export const AzureAppConfigurationSyncSchema = BaseSecretSyncSchema(
  SecretSync.AzureAppConfiguration,
  AzureAppConfigurationSyncOptionsConfig
)
  .extend({
    destination: z.literal(SecretSync.AzureAppConfiguration),
    destinationConfig: AzureAppConfigurationSyncDestinationConfigSchema
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.AzureAppConfiguration] }));

export const CreateAzureAppConfigurationSyncSchema = GenericCreateSecretSyncFieldsSchema(
  SecretSync.AzureAppConfiguration,
  AzureAppConfigurationSyncOptionsConfig
).extend({
  destinationConfig: AzureAppConfigurationSyncDestinationConfigInputSchema
});

export const UpdateAzureAppConfigurationSyncSchema = GenericUpdateSecretSyncFieldsSchema(
  SecretSync.AzureAppConfiguration,
  AzureAppConfigurationSyncOptionsConfig
).extend({
  destinationConfig: AzureAppConfigurationSyncDestinationConfigInputSchema.optional()
});

export const AzureAppConfigurationSyncListItemSchema = z
  .object({
    name: z.literal("Azure App Configuration"),
    connection: z.literal(AppConnectionProvider.AzureAppConfiguration),
    destination: z.literal(SecretSync.AzureAppConfiguration),
    canImportSecrets: z.literal(true),
    canRemoveSecretsOnDeletion: z.literal(true)
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.AzureAppConfiguration] }));
