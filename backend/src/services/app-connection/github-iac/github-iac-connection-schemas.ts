import { z } from "zod";

import { AppConnections } from "@app/lib/api-docs";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "@app/services/app-connection/app-connection-schemas";

import { APP_CONNECTION_NAME_MAP } from "../app-connection-maps";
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
    method: z.literal(GitHubIacConnectionMethod.App).describe(AppConnections.CREATE(AppConnection.GitHubIac).method),
    credentials: GitHubIacConnectionInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnection.GitHubIac).credentials
    )
  })
]);

export const CreateGitHubIacConnectionSchema = ValidateGitHubIacConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnection.GitHubIac)
);

export const UpdateGitHubIacConnectionSchema = z
  .object({
    credentials: GitHubIacConnectionInputCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnection.GitHubIac).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnection.GitHubIac));

const BaseGitHubIacConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnection.GitHubIac) });

export const GitHubIacConnectionSchema = BaseGitHubIacConnectionSchema.extend({
  method: z.literal(GitHubIacConnectionMethod.App),
  credentials: GitHubIacConnectionOutputCredentialsSchema
});

export const SanitizedGitHubIacConnectionSchema = z.discriminatedUnion("method", [
  BaseGitHubIacConnectionSchema.extend({
    method: z.literal(GitHubIacConnectionMethod.App),
    credentials: GitHubIacConnectionOutputCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnection.GitHubIac]} (GitHub App)` }))
]);

export const GitHubIacConnectionListItemSchema = z
  .object({
    name: z.literal("GitHub IaC"),
    app: z.literal(AppConnection.GitHubIac),
    // the below is preferable but currently breaks with our zod to json schema parser
    // methods: z.tuple([z.literal(GitHubConnectionMethod.App), z.literal(GitHubConnectionMethod.OAuth)]),
    methods: z.nativeEnum(GitHubIacConnectionMethod).array(),
    appClientSlug: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnection.GitHubIac] }));
