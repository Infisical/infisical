import { z } from "zod";

import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import {
  BaseSecretSyncSchema,
  GenericCreateSecretSyncFieldsSchema,
  GenericUpdateSecretSyncFieldsSchema
} from "@app/services/secret-sync/secret-sync-schemas";
import { TSyncOptionsConfig } from "@app/services/secret-sync/secret-sync-types";

import { SECRET_SYNC_NAME_MAP } from "../secret-sync-maps";

const FlooSyncDestinationConfigSchema = z.object({
  appId: z.string().trim().min(1, "App required").max(255).describe("The ID of the Floo app to sync secrets to.")
});

const FlooSyncOptionsSchema = z.object({});

const FlooSyncOptionsConfig: TSyncOptionsConfig = { canImportSecrets: true };

export const FlooSyncSchema = BaseSecretSyncSchema(SecretSync.Floo, FlooSyncOptionsConfig, FlooSyncOptionsSchema)
  .extend({
    destination: z.literal(SecretSync.Floo),
    destinationConfig: FlooSyncDestinationConfigSchema
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.Floo] }));

export const CreateFlooSyncSchema = GenericCreateSecretSyncFieldsSchema(
  SecretSync.Floo,
  FlooSyncOptionsConfig,
  FlooSyncOptionsSchema
).extend({
  destinationConfig: FlooSyncDestinationConfigSchema
});

export const UpdateFlooSyncSchema = GenericUpdateSecretSyncFieldsSchema(
  SecretSync.Floo,
  FlooSyncOptionsConfig,
  FlooSyncOptionsSchema
).extend({
  destinationConfig: FlooSyncDestinationConfigSchema.optional()
});

export const FlooSyncListItemSchema = z
  .object({
    name: z.literal("Floo"),
    connection: z.literal(AppConnection.Floo),
    destination: z.literal(SecretSync.Floo),
    canImportSecrets: z.literal(true),
    canRemoveSecretsOnDeletion: z.literal(true)
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.Floo] }));
