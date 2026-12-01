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

// Which repositories are scanned is the data source's resources, so a GitHub data source has nothing to configure.
export const GitHubDataSourceConfigSchema = z.object({});

export const GitHubDataSourceSchema = BaseSecretScanningDataSourceSchema({
  type: SecretScanningDataSource.GitHub,
  isConnectionRequired: true
})
  .extend({
    config: GitHubDataSourceConfigSchema,
    settings: SecretScanningDataSourceSettingsSchema
  })
  .describe(
    JSON.stringify({
      title: "GitHub"
    })
  );

export const CreateGitHubDataSourceSchema = BaseCreateSecretScanningDataSourceSchema({
  type: SecretScanningDataSource.GitHub,
  isConnectionRequired: true
})
  .extend({
    config: GitHubDataSourceConfigSchema,
    settings: SecretScanningDataSourceSettingsSchema.optional().describe(
      SecretScanningDataSources.CREATE(SecretScanningDataSource.GitHub).settings
    )
  })
  .describe(
    JSON.stringify({
      title: "GitHub"
    })
  );

export const UpdateGitHubDataSourceSchema = BaseUpdateSecretScanningDataSourceSchema(SecretScanningDataSource.GitHub)
  .extend({
    config: GitHubDataSourceConfigSchema.optional(),
    settings: SecretScanningDataSourceSettingsSchema.partial()
      .optional()
      .describe(SecretScanningDataSources.UPDATE(SecretScanningDataSource.GitHub).settings)
  })
  .describe(
    JSON.stringify({
      title: "GitHub"
    })
  );

export const GitHubDataSourceListItemSchema = z
  .object({
    name: z.literal("GitHub"),
    connection: z.literal(AppConnection.GitHubRadar),
    type: z.literal(SecretScanningDataSource.GitHub)
  })
  .describe(
    JSON.stringify({
      title: "GitHub"
    })
  );

export const GitHubFindingSchema = BaseSecretScanningFindingSchema.extend({
  dataSourceType: z.literal(SecretScanningDataSource.GitHub),
  details: GitRepositoryScanFindingDetailsSchema.describe(SecretScanningFindings.DEPRECATED_FIRST_LOCATION)
});

export const GitHubPullRequestScanMetadataSchema = z.object({
  pullRequestNumber: z.number().int().positive(),
  baseSha: z.string(),
  headSha: z.string(),
  checkRunId: z.number().int().positive(),
  // Every finding in the pull request's commits, including ones another scan saved first; set when the scan completes.
  findingIds: z.string().uuid().array().optional()
});
