import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { GitHubConnectionMethod } from "../../models/providers/github/github-connection-enums";
import {
  GitHubConnectionOAuthInputCredentialsSchema,
  GitHubConnectionAppInputCredentialsSchema,
  GitHubConnectionPatInputCredentialsSchema,
  ValidateGitHubConnectionCredentialsSchema
} from "../../models/providers/github/github-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const CreateGitHubConnectionSchema = ValidateGitHubConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.GitHub, {
    supportsGateways: true
  })
);

export const UpdateGitHubConnectionSchema = z
  .object({
    credentials: z
      .union([
        GitHubConnectionAppInputCredentialsSchema,
        GitHubConnectionOAuthInputCredentialsSchema,
        GitHubConnectionPatInputCredentialsSchema
      ])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.GitHub).credentials)
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.GitHub, {
      supportsGateways: true
    })
  );

const BaseGitHubConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.GitHub) });

export const SanitizedGitHubConnectionSchema = z.discriminatedUnion("method", [
  BaseGitHubConnectionSchema.extend({
    method: z.literal(GitHubConnectionMethod.App),
    credentials: z.object({
      instanceType: z.union([z.literal("server"), z.literal("cloud")]).optional(),
      host: z.string().optional(),
      gitHubAppId: z.string().uuid().nullish()
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitHub]} (GitHub App)` })),
  BaseGitHubConnectionSchema.extend({
    method: z.literal(GitHubConnectionMethod.OAuth),
    credentials: z.object({
      instanceType: z.union([z.literal("server"), z.literal("cloud")]).optional(),
      host: z.string().optional()
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitHub]} (OAuth)` })),
  BaseGitHubConnectionSchema.extend({
    method: z.literal(GitHubConnectionMethod.Pat),
    credentials: z.object({
      instanceType: z.union([z.literal("server"), z.literal("cloud")]).optional(),
      host: z.string().optional()
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitHub]} (Personal Access Token)` })
  )
]);

export const GitHubConnectionListItemSchema = z
  .object({
    name: z.literal("GitHub"),
    app: z.literal(AppConnectionProvider.GitHub),
    // the below is preferable but currently breaks with our zod to json schema parser
    // methods: z.tuple([z.literal(GitHubConnectionMethod.App), z.literal(GitHubConnectionMethod.OAuth)]),
    methods: z.nativeEnum(GitHubConnectionMethod).array(),
    oauthClientId: z.string().optional(),
    appClientSlug: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitHub] }));
