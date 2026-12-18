import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { GitHubConnectionMethod } from "./github-connection-enums";

export const GitHubConnectionOAuthInputCredentialsSchema = z.union([
  z.object({
    code: z.string().trim().min(1, "OAuth code required"),
    instanceType: z.literal("server"),
    host: z.string().trim().min(1, "Host is required for server instance type")
  }),
  z.object({
    code: z.string().trim().min(1, "OAuth code required"),
    instanceType: z.literal("cloud").optional(),
    host: z.string().trim().optional()
  })
]);

export const GitHubConnectionAppInputCredentialsSchema = z.union([
  z.object({
    code: z.string().trim().min(1, "GitHub App code required"),
    installationId: z.string().min(1, "GitHub App Installation ID required"),
    gitHubAppId: z.string().uuid().nullish(),
    instanceType: z.literal("server"),
    host: z.string().trim().min(1, "Host is required for server instance type")
  }),
  z.object({
    code: z.string().trim().min(1, "GitHub App code required"),
    installationId: z.string().min(1, "GitHub App Installation ID required"),
    gitHubAppId: z.string().uuid().nullish(),
    instanceType: z.literal("cloud").optional(),
    host: z.string().trim().optional()
  })
]);

export const GitHubConnectionPatInputCredentialsSchema = z.union([
  z.object({
    personalAccessToken: z.string().trim().min(1, "Personal Access Token required"),
    instanceType: z.literal("server"),
    host: z.string().trim().min(1, "Host is required for server instance type")
  }),
  z.object({
    personalAccessToken: z.string().trim().min(1, "Personal Access Token required"),
    instanceType: z.literal("cloud").optional(),
    host: z.string().trim().optional()
  })
]);

export const GitHubConnectionOAuthOutputCredentialsSchema = z.union([
  z.object({
    accessToken: z.string(),
    instanceType: z.literal("server"),
    host: z.string().trim().min(1)
  }),
  z.object({
    accessToken: z.string(),
    instanceType: z.literal("cloud").optional(),
    host: z.string().trim().optional()
  })
]);

export const GitHubConnectionAppOutputCredentialsSchema = z.union([
  z.object({
    installationId: z.string(),
    gitHubAppId: z.string().uuid().nullish(),
    instanceType: z.literal("server"),
    host: z.string().trim().min(1)
  }),
  z.object({
    installationId: z.string(),
    gitHubAppId: z.string().uuid().nullish(),
    instanceType: z.literal("cloud").optional(),
    host: z.string().trim().optional()
  })
]);

export const GitHubConnectionPatOutputCredentialsSchema = z.union([
  z.object({
    personalAccessToken: z.string(),
    instanceType: z.literal("server"),
    host: z.string().trim().min(1)
  }),
  z.object({
    personalAccessToken: z.string(),
    instanceType: z.literal("cloud").optional(),
    host: z.string().trim().optional()
  })
]);

export const ValidateGitHubConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal(GitHubConnectionMethod.App).describe(AppConnections.CREATE(AppConnectionProvider.GitHub).method),
    credentials: GitHubConnectionAppInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.GitHub).credentials
    )
  }),
  z.object({
    method: z
      .literal(GitHubConnectionMethod.OAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.GitHub).method),
    credentials: GitHubConnectionOAuthInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.GitHub).credentials
    )
  }),
  z.object({
    method: z.literal(GitHubConnectionMethod.Pat).describe(AppConnections.CREATE(AppConnectionProvider.GitHub).method),
    credentials: GitHubConnectionPatInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.GitHub).credentials
    )
  })
]);

export const BaseGitHubConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.GitHub)
});

export const GitHubConnectionSchema = z.intersection(
  BaseGitHubConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(GitHubConnectionMethod.App),
      credentials: GitHubConnectionAppOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(GitHubConnectionMethod.OAuth),
      credentials: GitHubConnectionOAuthOutputCredentialsSchema
    }),
    z.object({
      method: z.literal(GitHubConnectionMethod.Pat),
      credentials: GitHubConnectionPatOutputCredentialsSchema
    })
  ])
);
