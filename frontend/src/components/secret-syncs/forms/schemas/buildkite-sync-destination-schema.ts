import { z } from "zod";

import { BaseSecretSyncSchema } from "@app/components/secret-syncs/forms/schemas/base-secret-sync-schema";
import { SecretSync } from "@app/hooks/api/secretSyncs/enums";

export const BuildkiteSyncDestinationSchema = BaseSecretSyncSchema().merge(
  z.object({
    destination: z.literal(SecretSync.Buildkite),
    destinationConfig: z.object({
      organizationSlug: z.string().trim().min(1, "Organization is required"),
      clusterId: z.string().trim().min(1, "Cluster is required"),
      clusterName: z.string(),
      pipelines: z.object({ id: z.string(), name: z.string() }).array().optional()
    })
  })
);
