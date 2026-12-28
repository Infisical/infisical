import { z } from "zod";

import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSyncs } from "@app/lib/api-docs";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import {
  BaseSecretSyncSchema,
  GenericCreateSecretSyncFieldsSchema,
  GenericUpdateSecretSyncFieldsSchema
} from "@app/services/secret-sync/secret-sync-schemas";
import { TSyncOptionsConfig } from "@app/services/secret-sync/secret-sync-types";

import { SECRET_SYNC_NAME_MAP } from "../secret-sync-maps";

const DatabricksSyncDestinationConfigSchema = z.object({
  scope: z.string().trim().min(1, "Databricks scope required").describe(SecretSyncs.DESTINATION_CONFIG.DATABRICKS.scope)
});

const DatabricksSyncOptionsConfig: TSyncOptionsConfig = { canImportSecrets: false };

export const DatabricksSyncSchema = BaseSecretSyncSchema(SecretSync.Databricks, DatabricksSyncOptionsConfig)
  .extend({
    destination: z.literal(SecretSync.Databricks),
    destinationConfig: DatabricksSyncDestinationConfigSchema
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.Databricks] }));

export const CreateDatabricksSyncSchema = GenericCreateSecretSyncFieldsSchema(
  SecretSync.Databricks,
  DatabricksSyncOptionsConfig
).extend({
  destinationConfig: DatabricksSyncDestinationConfigSchema
});

export const UpdateDatabricksSyncSchema = GenericUpdateSecretSyncFieldsSchema(
  SecretSync.Databricks,
  DatabricksSyncOptionsConfig
).extend({
  destinationConfig: DatabricksSyncDestinationConfigSchema.optional()
});

export const DatabricksSyncListItemSchema = z
  .object({
    name: z.literal("Databricks"),
    connection: z.literal(AppConnectionProvider.Databricks),
    destination: z.literal(SecretSync.Databricks),
    canImportSecrets: z.literal(false),
    canRemoveSecretsOnDeletion: z.literal(true)
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.Databricks] }));
