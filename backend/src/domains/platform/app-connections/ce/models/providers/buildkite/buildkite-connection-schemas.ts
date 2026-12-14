import RE2 from "re2";
import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { BuildkiteConnectionMethod } from "./buildkite-connection-enums";

export const BuildkiteOrganizationSlugSchema = z
  .string()
  .trim()
  .min(1, "Organization slug required")
  .max(255)
  .regex(new RE2(/^[A-Za-z0-9_-]+$/), "Organization slug can only contain letters, numbers, underscores and hyphens");

export const BuildkiteConnectionApiTokenCredentialsSchema = z.object({
  apiToken: z
    .string()
    .trim()
    .min(1, "API access token required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.BUILDKITE.apiToken)
});

const BaseBuildkiteConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Buildkite)
});

export const BuildkiteConnectionSchema = z.discriminatedUnion("method", [
  BaseBuildkiteConnectionSchema.extend({
    method: z.literal(BuildkiteConnectionMethod.ApiToken),
    credentials: BuildkiteConnectionApiTokenCredentialsSchema
  })
]);

export const SanitizedBuildkiteConnectionSchema = z.discriminatedUnion("method", [
  BaseBuildkiteConnectionSchema.extend({
    method: z.literal(BuildkiteConnectionMethod.ApiToken),
    credentials: BuildkiteConnectionApiTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Buildkite]} (API Token)` }))
]);

export const ValidateBuildkiteConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(BuildkiteConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Buildkite).method),
    credentials: BuildkiteConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Buildkite).credentials
    )
  })
]);

export const CreateBuildkiteConnectionSchema = ValidateBuildkiteConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Buildkite)
);

export const UpdateBuildkiteConnectionSchema = z
  .object({
    credentials: BuildkiteConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Buildkite).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Buildkite));

export const BuildkiteConnectionListItemSchema = z
  .object({
    name: z.literal("Buildkite"),
    app: z.literal(AppConnectionProvider.Buildkite),
    methods: z.nativeEnum(BuildkiteConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Buildkite] }));
