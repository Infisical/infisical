import RE2 from "re2";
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
import {
  CLOUDFLARE_WORKERS_BUILD_VARIABLE_TYPES,
  CloudflareWorkersSyncScope,
  CloudflareWorkersVariableType
} from "./cloudflare-workers-constants";

const CloudflareWorkersSyncDestinationConfigSchema = z.object({
  scriptId: z
    .string()
    .min(1, "Script ID is required")
    .max(64)
    .refine((val) => {
      const re2 = new RE2(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
      return re2.test(val);
    }, "Invalid script ID format")
    .describe(SecretSyncs.DESTINATION_CONFIG.CLOUDFLARE_WORKERS.scriptId),
  variableType: z
    .nativeEnum(CloudflareWorkersVariableType)
    .optional()
    .describe(SecretSyncs.DESTINATION_CONFIG.CLOUDFLARE_WORKERS.variableType),
  previewName: z
    .string()
    .trim()
    .min(1, "Preview name is required")
    .max(255)
    .optional()
    .describe(SecretSyncs.DESTINATION_CONFIG.CLOUDFLARE_WORKERS.previewName),
  scope: z
    .nativeEnum(CloudflareWorkersSyncScope)
    .optional()
    .describe(SecretSyncs.DESTINATION_CONFIG.CLOUDFLARE_WORKERS.scope),
  triggerId: z.string().uuid().optional().describe(SecretSyncs.DESTINATION_CONFIG.CLOUDFLARE_WORKERS.triggerId)
});

const addScopeIssues = (config: z.infer<typeof CloudflareWorkersSyncDestinationConfigSchema>, ctx: z.RefinementCtx) => {
  if (config.scope !== CloudflareWorkersSyncScope.Build) {
    if (config.triggerId !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["triggerId"],
        message: "A build trigger only applies when the scope is build."
      });
    }
    return;
  }

  if (!config.triggerId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["triggerId"],
      message: "A build trigger is required when the scope is build."
    });
  }

  if (config.previewName !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["previewName"],
      message: "Previews only take runtime variables. Remove the preview or set the scope to runtime."
    });
  }

  if (config.variableType && !CLOUDFLARE_WORKERS_BUILD_VARIABLE_TYPES.has(config.variableType)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["variableType"],
      message: "Build variables can only be secret_text or plain_text."
    });
  }
};

const CloudflareWorkersSyncAdditionalOptionsSchema = z.object({
  syncNonSecretBindings: z
    .boolean()
    .optional()
    .describe(SecretSyncs.ADDITIONAL_SYNC_OPTIONS.CLOUDFLARE_WORKERS.syncNonSecretBindings)
});

const CloudflareWorkersSyncOptionsConfig: TSyncOptionsConfig = { canImportSecrets: false };

export const CloudflareWorkersSyncSchema = BaseSecretSyncSchema(
  SecretSync.CloudflareWorkers,
  CloudflareWorkersSyncOptionsConfig,
  CloudflareWorkersSyncAdditionalOptionsSchema
)
  .extend({
    destination: z.literal(SecretSync.CloudflareWorkers),
    destinationConfig: CloudflareWorkersSyncDestinationConfigSchema
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.CloudflareWorkers] }));

export const CreateCloudflareWorkersSyncSchema = GenericCreateSecretSyncFieldsSchema(
  SecretSync.CloudflareWorkers,
  CloudflareWorkersSyncOptionsConfig,
  CloudflareWorkersSyncAdditionalOptionsSchema
).extend({
  // New syncs always get a type. It stays optional elsewhere because syncs created before it existed have
  // none, and those keep skipping same-name plaintext and JSON variables.
  destinationConfig: CloudflareWorkersSyncDestinationConfigSchema.extend({
    variableType: z
      .nativeEnum(CloudflareWorkersVariableType)
      .default(CloudflareWorkersVariableType.Secret)
      .describe(SecretSyncs.DESTINATION_CONFIG.CLOUDFLARE_WORKERS.variableType),
    scope: z
      .nativeEnum(CloudflareWorkersSyncScope)
      .default(CloudflareWorkersSyncScope.Runtime)
      .describe(SecretSyncs.DESTINATION_CONFIG.CLOUDFLARE_WORKERS.scope)
  }).superRefine(addScopeIssues)
});

export const UpdateCloudflareWorkersSyncSchema = GenericUpdateSecretSyncFieldsSchema(
  SecretSync.CloudflareWorkers,
  CloudflareWorkersSyncOptionsConfig,
  CloudflareWorkersSyncAdditionalOptionsSchema
).extend({
  destinationConfig: CloudflareWorkersSyncDestinationConfigSchema.superRefine(addScopeIssues).optional()
});

export const CloudflareWorkersSyncListItemSchema = z
  .object({
    name: z.literal("Cloudflare Workers"),
    connection: z.literal(AppConnectionProvider.Cloudflare),
    destination: z.literal(SecretSync.CloudflareWorkers),
    canImportSecrets: z.literal(false),
    canRemoveSecretsOnDeletion: z.literal(true)
  })
  .describe(JSON.stringify({ title: SECRET_SYNC_NAME_MAP[SecretSync.CloudflareWorkers] }));
