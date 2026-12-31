import { z } from "zod";

import {
  BitbucketDataSourceSchema,
  BitbucketFindingSchema
} from "./providers/bitbucket/bitbucket-secret-scanning-schemas";
import { GitHubDataSourceSchema, GitHubFindingSchema } from "./providers/github/github-secret-scanning-schemas";
import { GitLabDataSourceSchema, GitLabFindingSchema } from "./providers/gitlab/gitlab-secret-scanning-schemas";

export const SecretScanningDataSourceSchema = z.discriminatedUnion("type", [
  GitHubDataSourceSchema,
  BitbucketDataSourceSchema,
  GitLabDataSourceSchema
]);

export const SecretScanningFindingSchema = z.discriminatedUnion("dataSourceType", [
  GitHubFindingSchema.describe(
    JSON.stringify({
      title: "GitHub"
    })
  ),
  BitbucketFindingSchema.describe(
    JSON.stringify({
      title: "Bitbucket"
    })
  ),
  GitLabFindingSchema.describe(
    JSON.stringify({
      title: "GitLab"
    })
  )
]);
