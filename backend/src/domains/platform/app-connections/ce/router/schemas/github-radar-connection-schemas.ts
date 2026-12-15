import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { GitHubRadarConnectionMethod } from "../../models/providers/github-radar/github-radar-connection-enums";
import {
  GitHubRadarConnectionInputCredentialsSchema,
  GitHubRadarConnectionOutputCredentialsSchema,
  ValidateGitHubRadarConnectionCredentialsSchema
} from "../../models/providers/github-radar/github-radar-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const CreateGitHubRadarConnectionSchema = ValidateGitHubRadarConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.GitHubRadar)
);

export const UpdateGitHubRadarConnectionSchema = z
  .object({
    credentials: GitHubRadarConnectionInputCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.GitHubRadar).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.GitHubRadar));

const BaseGitHubRadarConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.GitHubRadar)
});

export const SanitizedGitHubRadarConnectionSchema = z.discriminatedUnion("method", [
  BaseGitHubRadarConnectionSchema.extend({
    method: z.literal(GitHubRadarConnectionMethod.App),
    credentials: GitHubRadarConnectionOutputCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitHubRadar]} (GitHub App)` }))
]);

export const GitHubRadarConnectionListItemSchema = z
  .object({
    name: z.literal("GitHub Radar"),
    app: z.literal(AppConnectionProvider.GitHubRadar),
    // the below is preferable but currently breaks with our zod to json schema parser
    // methods: z.tuple([z.literal(GitHubConnectionMethod.App), z.literal(GitHubConnectionMethod.OAuth)]),
    methods: z.nativeEnum(GitHubRadarConnectionMethod).array(),
    appClientSlug: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitHubRadar] }));
