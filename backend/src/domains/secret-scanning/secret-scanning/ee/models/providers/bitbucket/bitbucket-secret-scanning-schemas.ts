import { z } from "zod";

import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { SecretScanningDataSources, SecretScanningFindings } from "../../secret-scanning-api-docs";
import { SecretScanningDataSource } from "../../secret-scanning-enums";
import {
  BaseSecretScanningDataSourceSchema,
  BaseSecretScanningFindingSchema,
  GitRepositoryScanFindingDetailsSchema,
  SecretScanningSharedConfigSchema
} from "../../secret-scanning-schemas";

export const BitbucketDataSourceConfigSchema = SecretScanningSharedConfigSchema.extend({
  workspaceSlug: z
    .string()
    .min(1, "Workspace slug required")
    .max(128)
    .describe(SecretScanningDataSources.CONFIG.BITBUCKET.workspaceSlug)
});

export const BitbucketDataSourceSchema = BaseSecretScanningDataSourceSchema({
  type: SecretScanningDataSource.Bitbucket,
  isConnectionRequired: true
})
  .extend({
    config: BitbucketDataSourceConfigSchema
  })
  .describe(
    JSON.stringify({
      title: "Bitbucket"
    })
  );

export const BitbucketDataSourceListItemSchema = z
  .object({
    name: z.literal("Bitbucket"),
    connection: z.literal(AppConnectionProvider.Bitbucket),
    type: z.literal(SecretScanningDataSource.Bitbucket)
  })
  .describe(
    JSON.stringify({
      title: "Bitbucket"
    })
  );

export const BitbucketFindingSchema = BaseSecretScanningFindingSchema.extend({
  dataSourceType: z.literal(SecretScanningDataSource.Bitbucket),
  details: GitRepositoryScanFindingDetailsSchema.describe(SecretScanningFindings.DEPRECATED_FIRST_LOCATION)
});

export const BitbucketDataSourceCredentialsSchema = z.object({
  webhookId: z.string(),
  webhookSecret: z.string()
});
