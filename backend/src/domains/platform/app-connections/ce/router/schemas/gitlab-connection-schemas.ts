import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { GitLabConnectionMethod } from "../../models/providers/gitlab/gitlab-connection-enums";
import {
  GitLabConnectionAccessTokenCredentialsSchema,
  GitLabConnectionOAuthCredentialsSchema,
  GitLabConnectionOAuthOutputCredentialsSchema,
  GitLabConnectionRefreshTokenCredentialsSchema,
  ValidateGitLabConnectionCredentialsSchema
} from "../../models/providers/gitlab/gitlab-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseGitLabConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.GitLab)
});

export const SanitizedGitLabConnectionSchema = z.discriminatedUnion("method", [
  BaseGitLabConnectionSchema.extend({
    method: z.literal(GitLabConnectionMethod.AccessToken),
    credentials: GitLabConnectionAccessTokenCredentialsSchema.pick({
      instanceUrl: true,
      accessTokenType: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitLab]} (Access Token)` })),
  BaseGitLabConnectionSchema.extend({
    method: z.literal(GitLabConnectionMethod.OAuth),
    credentials: GitLabConnectionOAuthOutputCredentialsSchema.pick({
      instanceUrl: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitLab]} (OAuth)` }))
]);

export const CreateGitLabConnectionSchema = ValidateGitLabConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.GitLab)
);

export const UpdateGitLabConnectionSchema = z
  .object({
    credentials: z
      .union([
        GitLabConnectionAccessTokenCredentialsSchema,
        GitLabConnectionOAuthOutputCredentialsSchema,
        GitLabConnectionRefreshTokenCredentialsSchema,
        GitLabConnectionOAuthCredentialsSchema
      ])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.GitLab).credentials)
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.GitLab));

export const GitLabConnectionListItemSchema = z
  .object({
    name: z.literal("GitLab"),
    app: z.literal(AppConnectionProvider.GitLab),
    methods: z.nativeEnum(GitLabConnectionMethod).array(),
    oauthClientId: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitLab] }));
