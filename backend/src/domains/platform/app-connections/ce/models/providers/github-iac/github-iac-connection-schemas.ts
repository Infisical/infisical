import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { GitHubIacConnectionMethod } from "./github-iac-connection-enums";

export const GitHubIacConnectionInputCredentialsSchema = z.object({
  code: z.string().trim().min(1, "GitHub IaC App code required").max(512),
  installationId: z
    .string()
    .trim()
    .regex(/^[1-9][0-9]{0,19}$/, "GitHub IaC App Installation ID must be a number")
});

export const GitHubIacConnectionOutputCredentialsSchema = z.object({
  installationId: z.string(),
  // The installation's repositories the user who connected it could access then. Absent on a connection made before
  // Infisical recorded them, which has to be reconnected.
  repositoryIds: z.number().int().positive().array().optional()
});

export const ValidateGitHubIacConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(GitHubIacConnectionMethod.App)
      .describe(AppConnections.CREATE(AppConnectionProvider.GitHubIac).method),
    credentials: GitHubIacConnectionInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.GitHubIac).credentials
    )
  })
]);

export const BaseGitHubIacConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.GitHubIac)
});

export const GitHubIacConnectionSchema = BaseGitHubIacConnectionSchema.extend({
  method: z.literal(GitHubIacConnectionMethod.App),
  credentials: GitHubIacConnectionOutputCredentialsSchema
});
