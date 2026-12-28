import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { GitLabAccessTokenType, GitLabConnectionMethod } from "./gitlab-connection-enums";

export const GitLabConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Access Token required")
    .describe(AppConnections.CREDENTIALS.GITLAB.accessToken),
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Instance URL")
    .optional()
    .describe(AppConnections.CREDENTIALS.GITLAB.instanceUrl),
  accessTokenType: z.nativeEnum(GitLabAccessTokenType).describe(AppConnections.CREDENTIALS.GITLAB.accessTokenType)
});

export const GitLabConnectionOAuthCredentialsSchema = z.object({
  code: z.string().trim().min(1, "OAuth code required").describe(AppConnections.CREDENTIALS.GITLAB.code),
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Instance URL")
    .optional()
    .describe(AppConnections.CREDENTIALS.GITLAB.instanceUrl)
});

export const GitLabConnectionOAuthOutputCredentialsSchema = z.object({
  accessToken: z.string().trim(),
  refreshToken: z.string().trim(),
  expiresAt: z.date(),
  tokenType: z.string().optional().default("bearer"),
  createdAt: z.string().optional(),
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Instance URL")
    .optional()
    .describe(AppConnections.CREDENTIALS.GITLAB.instanceUrl)
});

export const GitLabConnectionRefreshTokenCredentialsSchema = z.object({
  refreshToken: z.string().trim().min(1, "Refresh token required"),
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Instance URL")
    .optional()
    .describe(AppConnections.CREDENTIALS.GITLAB.instanceUrl)
});

export const BaseGitLabConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.GitLab)
});

export const GitLabConnectionSchema = z.intersection(
  BaseGitLabConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(GitLabConnectionMethod.AccessToken),
      credentials: GitLabConnectionAccessTokenCredentialsSchema
    }),
    z.object({
      method: z.literal(GitLabConnectionMethod.OAuth),
      credentials: GitLabConnectionOAuthOutputCredentialsSchema
    })
  ])
);

export const ValidateGitLabConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(GitLabConnectionMethod.AccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.GitLab).method),
    credentials: GitLabConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.GitLab).credentials
    )
  }),
  z.object({
    method: z
      .literal(GitLabConnectionMethod.OAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.GitLab).method),
    credentials: z
      .union([
        GitLabConnectionOAuthCredentialsSchema,
        GitLabConnectionRefreshTokenCredentialsSchema,
        GitLabConnectionOAuthOutputCredentialsSchema
      ])
      .describe(AppConnections.CREATE(AppConnectionProvider.GitLab).credentials)
  })
]);
