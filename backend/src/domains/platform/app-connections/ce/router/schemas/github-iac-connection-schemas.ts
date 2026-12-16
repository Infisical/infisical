import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { GitHubIacConnectionMethod } from "../../models/providers/github-iac/github-iac-connection-enums";
import {
  GitHubIacConnectionInputCredentialsSchema,
  GitHubIacConnectionOutputCredentialsSchema,
  ValidateGitHubIacConnectionCredentialsSchema
} from "../../models/providers/github-iac/github-iac-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const CreateGitHubIacConnectionSchema = ValidateGitHubIacConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.GitHubIac)
);

export const UpdateGitHubIacConnectionSchema = z
  .object({
    credentials: GitHubIacConnectionInputCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.GitHubIac).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.GitHubIac));

const BaseGitHubIacConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.GitHubIac)
});

export const SanitizedGitHubIacConnectionSchema = z.discriminatedUnion("method", [
  BaseGitHubIacConnectionSchema.extend({
    method: z.literal(GitHubIacConnectionMethod.App),
    credentials: GitHubIacConnectionOutputCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitHubIac]} (GitHub App)` }))
]);

export const GitHubIacConnectionListItemSchema = z
  .object({
    name: z.literal("GitHub IaC"),
    app: z.literal(AppConnectionProvider.GitHubIac),
    methods: z.nativeEnum(GitHubIacConnectionMethod).array(),
    appClientSlug: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.GitHubIac] }));
