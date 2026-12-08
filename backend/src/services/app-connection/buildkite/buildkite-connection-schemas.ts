import RE2 from "re2";
import z from "zod";

import { AppConnections } from "@app/lib/api-docs";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "@app/services/app-connection/app-connection-schemas";

import { APP_CONNECTION_NAME_MAP } from "../app-connection-maps";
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
  app: z.literal(AppConnection.Buildkite)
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
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnection.Buildkite]} (API Token)` }))
]);

export const ValidateBuildkiteConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(BuildkiteConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnection.Buildkite).method),
    credentials: BuildkiteConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnection.Buildkite).credentials
    )
  })
]);

export const CreateBuildkiteConnectionSchema = ValidateBuildkiteConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnection.Buildkite)
);

export const UpdateBuildkiteConnectionSchema = z
  .object({
    credentials: BuildkiteConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnection.Buildkite).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnection.Buildkite));

export const BuildkiteConnectionListItemSchema = z
  .object({
    name: z.literal("Buildkite"),
    app: z.literal(AppConnection.Buildkite),
    methods: z.nativeEnum(BuildkiteConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnection.Buildkite] }));
