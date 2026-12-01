import { z } from "zod";

import { SecretScanningDataSource } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-enums";
import {
  BaseCreateSecretScanningDataSourceSchema,
  BaseSecretScanningDataSourceSchema,
  BaseSecretScanningFindingSchema,
  BaseUpdateSecretScanningDataSourceSchema,
  GitRepositoryScanFindingDetailsSchema,
  SecretScanningDataSourceSettingsSchema
} from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-schemas";
import { SecretScanningDataSources, SecretScanningFindings } from "@app/lib/api-docs";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

export const BitbucketDataSourceConfigSchema = z.object({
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
    config: BitbucketDataSourceConfigSchema,
    settings: SecretScanningDataSourceSettingsSchema
  })
  .describe(
    JSON.stringify({
      title: "Bitbucket"
    })
  );

export const CreateBitbucketDataSourceSchema = BaseCreateSecretScanningDataSourceSchema({
  type: SecretScanningDataSource.Bitbucket,
  isConnectionRequired: true
})
  .extend({
    config: BitbucketDataSourceConfigSchema,
    settings: SecretScanningDataSourceSettingsSchema.optional().describe(
      SecretScanningDataSources.CREATE(SecretScanningDataSource.Bitbucket).settings
    )
  })
  .describe(
    JSON.stringify({
      title: "Bitbucket"
    })
  );

export const UpdateBitbucketDataSourceSchema = BaseUpdateSecretScanningDataSourceSchema(
  SecretScanningDataSource.Bitbucket
)
  .extend({
    config: BitbucketDataSourceConfigSchema.optional(),
    settings: SecretScanningDataSourceSettingsSchema.partial()
      .optional()
      .describe(SecretScanningDataSources.UPDATE(SecretScanningDataSource.Bitbucket).settings)
  })
  .describe(
    JSON.stringify({
      title: "Bitbucket"
    })
  );

export const BitbucketDataSourceListItemSchema = z
  .object({
    name: z.literal("Bitbucket"),
    connection: z.literal(AppConnection.Bitbucket),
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
