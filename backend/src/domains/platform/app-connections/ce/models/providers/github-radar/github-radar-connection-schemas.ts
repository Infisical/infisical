import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { GitHubRadarConnectionMethod } from "./github-radar-connection-enums";

export const GitHubRadarConnectionInputCredentialsSchema = z.object({
  code: z.string().trim().min(1, "GitHub Radar App code required"),
  installationId: z.string().min(1, "GitHub Radar App Installation ID required")
});

export const GitHubRadarConnectionOutputCredentialsSchema = z.object({
  installationId: z.string()
});

export const ValidateGitHubRadarConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(GitHubRadarConnectionMethod.App)
      .describe(AppConnections.CREATE(AppConnectionProvider.GitHubRadar).method),
    credentials: GitHubRadarConnectionInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.GitHubRadar).credentials
    )
  })
]);

export const BaseGitHubRadarConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.GitHubRadar)
});

export const GitHubRadarConnectionSchema = BaseGitHubRadarConnectionSchema.extend({
  method: z.literal(GitHubRadarConnectionMethod.App),
  credentials: GitHubRadarConnectionOutputCredentialsSchema
});
