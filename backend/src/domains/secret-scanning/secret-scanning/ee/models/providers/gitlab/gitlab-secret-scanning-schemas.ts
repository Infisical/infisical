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
import { GitLabDataSourceScope } from "./gitlab-secret-scanning-enums";

export const GitLabDataSourceConfigSchema = z.discriminatedUnion("scope", [
  SecretScanningSharedConfigSchema.extend({
    scope: z.literal(GitLabDataSourceScope.Group).describe(SecretScanningDataSources.CONFIG.GITLAB.scope),
    groupId: z.number().describe(SecretScanningDataSources.CONFIG.GITLAB.groupId),
    groupName: z.string().trim().max(256).optional().describe(SecretScanningDataSources.CONFIG.GITLAB.groupName)
  }),
  SecretScanningSharedConfigSchema.extend({
    scope: z.literal(GitLabDataSourceScope.Account).describe(SecretScanningDataSources.CONFIG.GITLAB.scope)
  }),
  SecretScanningSharedConfigSchema.extend({
    scope: z.literal(GitLabDataSourceScope.Project).describe(SecretScanningDataSources.CONFIG.GITLAB.scope),
    projectName: z.string().trim().max(256).optional().describe(SecretScanningDataSources.CONFIG.GITLAB.projectName),
    projectId: z.number().describe(SecretScanningDataSources.CONFIG.GITLAB.projectId)
  })
]);

export const GitLabDataSourceSchema = BaseSecretScanningDataSourceSchema({
  type: SecretScanningDataSource.GitLab,
  isConnectionRequired: true
})
  .extend({
    config: GitLabDataSourceConfigSchema
  })
  .describe(
    JSON.stringify({
      title: "GitLab"
    })
  );

export const GitLabDataSourceListItemSchema = z
  .object({
    name: z.literal("GitLab"),
    connection: z.literal(AppConnectionProvider.GitLab),
    type: z.literal(SecretScanningDataSource.GitLab)
  })
  .describe(
    JSON.stringify({
      title: "GitLab"
    })
  );

export const GitLabFindingSchema = BaseSecretScanningFindingSchema.extend({
  dataSourceType: z.literal(SecretScanningDataSource.GitLab),
  details: GitRepositoryScanFindingDetailsSchema.describe(SecretScanningFindings.DEPRECATED_FIRST_LOCATION)
});

// A group or project data source has one hook. GitLab has no account-level hook, so an account data source
// has one on each included project.
export const GitLabDataSourceCredentialsSchema = z.union([
  z.object({
    token: z.string(),
    hookId: z.number()
  }),
  z.object({
    token: z.string(),
    projectHooks: z.array(z.object({ projectId: z.number(), projectName: z.string(), hookId: z.number() }))
  })
]);
