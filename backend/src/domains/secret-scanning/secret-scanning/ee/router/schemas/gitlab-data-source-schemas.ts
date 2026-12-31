import { GitLabDataSourceConfigSchema } from "../../models/providers/gitlab/gitlab-secret-scanning-schemas";
import { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import {
  BaseCreateSecretScanningDataSourceSchema,
  BaseUpdateSecretScanningDataSourceSchema
} from "./secret-scanning-data-source-schemas";

export const CreateGitLabDataSourceSchema = BaseCreateSecretScanningDataSourceSchema({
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

export const UpdateGitLabDataSourceSchema = BaseUpdateSecretScanningDataSourceSchema(SecretScanningDataSource.GitLab)
  .extend({
    config: GitLabDataSourceConfigSchema.optional()
  })
  .describe(
    JSON.stringify({
      title: "GitLab"
    })
  );
