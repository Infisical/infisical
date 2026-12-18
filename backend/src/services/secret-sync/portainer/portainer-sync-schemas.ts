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

const PortainerSyncDestinationConfigSchema = z.object({
  environmentId: z
    .number()
    .int()
    .positive("Environment is required")
    .describe(SecretSyncs.DESTINATION_CONFIG.PORTAINER.environmentId),
  stackId: z.number().int().positive("Stack is required").describe(SecretSyncs.DESTINATION_CONFIG.PORTAINER.stackId)
});

const PortainerSyncOptionsConfig: TSyncOptionsConfig = { canImportSecrets: true };

export const PortainerSyncSchema = BaseSecretSyncSchema(SecretSync.Portainer, PortainerSyncOptionsConfig)
  .extend({
    destination: z.literal(SecretSync.Portainer),
    destinationConfig: PortainerSyncDestinationConfigSchema
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.Portainer] }));

export const CreatePortainerSyncSchema = GenericCreateSecretSyncFieldsSchema(
  SecretSync.Portainer,
  PortainerSyncOptionsConfig
).extend({
  destinationConfig: PortainerSyncDestinationConfigSchema
});

export const UpdatePortainerSyncSchema = GenericUpdateSecretSyncFieldsSchema(
  SecretSync.Portainer,
  PortainerSyncOptionsConfig
).extend({
  destinationConfig: PortainerSyncDestinationConfigSchema.optional()
});

export const PortainerSyncListItemSchema = z
  .object({
    name: z.literal("Portainer"),
    connection: z.literal(AppConnectionProvider.Portainer),
    destination: z.literal(SecretSync.Portainer),
    canImportSecrets: z.literal(true),
    canRemoveSecretsOnDeletion: z.literal(true)
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.Portainer] }));
