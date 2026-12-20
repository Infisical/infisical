import { z } from "zod";

import { BaseSecretSyncSchema } from "@app/components/secret-syncs/forms/schemas/base-secret-sync-schema";
import { SecretSync } from "@app/hooks/api/secretSyncs/enums";
import {
  CloudflareWorkersSyncScope,
  CloudflareWorkersVariableType
} from "@app/hooks/api/secretSyncs/types/cloudflare-workers-sync";

export const CloudflareWorkersSyncDestinationSchema = BaseSecretSyncSchema(
  z.object({
    syncNonSecretBindings: z.boolean().optional().default(false)
  })
).merge(
  z.object({
    destination: z.literal(SecretSync.CloudflareWorkers),
    destinationConfig: z
      .object({
        scriptId: z
          .string()
          .trim()
          .min(1, "Script ID is required")
          .max(64)
          .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "Invalid script ID format"),
        variableType: z.nativeEnum(CloudflareWorkersVariableType).optional(),
        previewName: z.string().trim().min(1, "Preview name is required").max(255).optional(),
        scope: z.nativeEnum(CloudflareWorkersSyncScope).optional(),
        triggerId: z.string().optional()
      })
      .superRefine((config, ctx) => {
        if (config.scope !== CloudflareWorkersSyncScope.Build) return;
        if (!config.triggerId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["triggerId"],
            message: "Build trigger is required"
          });
        }
        if (config.variableType === CloudflareWorkersVariableType.Json) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["variableType"],
            message: "Build variables can only be secrets or text"
          });
        }
      })
  })
);
