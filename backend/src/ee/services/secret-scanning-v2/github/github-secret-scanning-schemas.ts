import { z } from "zod";

import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretScanningDataSource } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-enums";
import {
  BaseCreateSecretScanningDataSourceSchema,
  BaseSecretScanningDataSourceSchema,
  BaseSecretScanningFindingSchema,
  BaseUpdateSecretScanningDataSourceSchema,
  GitRepositoryScanFindingDetailsSchema,
  SecretScanningSharedConfigSchema
} from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-schemas";
import { SecretScanningFindings } from "@app/lib/api-docs";

// Which repositories are scanned is the data source's resources, so a GitHub data source has only the shared config.
export const GitHubDataSourceConfigSchema = SecretScanningSharedConfigSchema;

export const GitHubDataSourceSchema = BaseSecretScanningDataSourceSchema({
  type: SecretScanningDataSource.GitHub,
  isConnectionRequired: true
})
  .extend({
    config: GitHubDataSourceConfigSchema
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
    config: GitHubDataSourceConfigSchema
  })
  .describe(
    JSON.stringify({
      title: "GitHub"
    })
  );

export const UpdateGitHubDataSourceSchema = BaseUpdateSecretScanningDataSourceSchema(SecretScanningDataSource.GitHub)
  .extend({
    config: GitHubDataSourceConfigSchema.optional()
  })
  .describe(
    JSON.stringify({
      title: "GitHub"
    })
  );

export const GitHubDataSourceListItemSchema = z
  .object({
    name: z.literal("GitHub"),
    connection: z.literal(AppConnectionProvider.GitHubRadar),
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
  findingIds: z.string().uuid().array().optional(),
  // Set when the scan completes, for a later check deciding whether it can skip the commits this one scanned: a scan
  // with no digest, or one that stopped at a GitHub API limit, is never built on.
  scanSettingsDigest: z.string().optional(),
  isComplete: z.boolean().optional(),
  // The locations the scan matched, which a later check carries for the commits it skips.
  fingerprints: z.string().array().optional()
});
