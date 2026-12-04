import { z } from "zod";

import { SecretSyncs } from "@app/lib/api-docs";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { BuildkiteOrganizationSlugSchema } from "@app/services/app-connection/buildkite/buildkite-connection-schemas";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import {
  BaseSecretSyncSchema,
  GenericCreateSecretSyncFieldsSchema,
  GenericUpdateSecretSyncFieldsSchema
} from "@app/services/secret-sync/secret-sync-schemas";
import { TSyncOptionsConfig } from "@app/services/secret-sync/secret-sync-types";

import { SECRET_SYNC_NAME_MAP } from "../secret-sync-maps";
import { BUILDKITE_MAX_PIPELINES } from "./buildkite-sync-constants";

const BuildkitePipelineSchema = z.object({
  id: z
    .string()
    .trim()
    .uuid("Pipeline ID must be a UUID")
    .describe(SecretSyncs.DESTINATION_CONFIG.BUILDKITE.pipelineId),
  name: z
    .string()
    .trim()
    .min(1, "Pipeline name required")
    .max(255)
    .describe(SecretSyncs.DESTINATION_CONFIG.BUILDKITE.pipelineName)
});

const BuildkiteSyncDestinationConfigSchema = z.object({
  organizationSlug: BuildkiteOrganizationSlugSchema.describe(SecretSyncs.DESTINATION_CONFIG.BUILDKITE.organizationSlug),
  clusterId: z
    .string()
    .trim()
    .uuid("Cluster ID must be a UUID")
    .describe(SecretSyncs.DESTINATION_CONFIG.BUILDKITE.clusterId),
  clusterName: z
    .string()
    .trim()
    .min(1, "Cluster name required")
    .max(255)
    .describe(SecretSyncs.DESTINATION_CONFIG.BUILDKITE.clusterName),
  pipelines: BuildkitePipelineSchema.array().optional().describe(SecretSyncs.DESTINATION_CONFIG.BUILDKITE.pipelines)
});

// Bounded only on input, so lowering the limit later never stops a saved sync from loading
const BuildkiteSyncDestinationConfigInputSchema = BuildkiteSyncDestinationConfigSchema.extend({
  pipelines: BuildkitePipelineSchema.array()
    .max(BUILDKITE_MAX_PIPELINES, `Select at most ${BUILDKITE_MAX_PIPELINES} pipelines`)
    .optional()
    .describe(SecretSyncs.DESTINATION_CONFIG.BUILDKITE.pipelines)
});

const BuildkiteSyncOptionsConfig: TSyncOptionsConfig = { canImportSecrets: false };

export const BuildkiteSyncSchema = BaseSecretSyncSchema(SecretSync.Buildkite, BuildkiteSyncOptionsConfig)
  .extend({
    destination: z.literal(SecretSync.Buildkite),
    destinationConfig: BuildkiteSyncDestinationConfigSchema
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.Buildkite] }));

export const CreateBuildkiteSyncSchema = GenericCreateSecretSyncFieldsSchema(
  SecretSync.Buildkite,
  BuildkiteSyncOptionsConfig
).extend({
  destinationConfig: BuildkiteSyncDestinationConfigInputSchema
});

export const UpdateBuildkiteSyncSchema = GenericUpdateSecretSyncFieldsSchema(
  SecretSync.Buildkite,
  BuildkiteSyncOptionsConfig
).extend({
  destinationConfig: BuildkiteSyncDestinationConfigInputSchema.optional()
});

export const BuildkiteSyncListItemSchema = z
  .object({
    name: z.literal("Buildkite"),
    connection: z.literal(AppConnection.Buildkite),
    destination: z.literal(SecretSync.Buildkite),
    canImportSecrets: z.literal(false),
    canRemoveSecretsOnDeletion: z.literal(true)
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.Buildkite] }));
