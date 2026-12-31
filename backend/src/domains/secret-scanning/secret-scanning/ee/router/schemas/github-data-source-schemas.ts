import { GitHubDataSourceConfigSchema } from "../../models/providers/github/github-secret-scanning-schemas";
import { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import {
  BaseCreateSecretScanningDataSourceSchema,
  BaseUpdateSecretScanningDataSourceSchema
} from "./secret-scanning-data-source-schemas";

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
