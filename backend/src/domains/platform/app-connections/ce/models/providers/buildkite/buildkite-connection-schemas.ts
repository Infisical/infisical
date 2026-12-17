import RE2 from "re2";
import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BaseBuildkiteConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Buildkite)
});

export const BuildkiteConnectionSchema = z.discriminatedUnion("method", [
  BaseBuildkiteConnectionSchema.extend({
    method: z.literal(BuildkiteConnectionMethod.ApiToken),
    credentials: BuildkiteConnectionApiTokenCredentialsSchema
  })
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
