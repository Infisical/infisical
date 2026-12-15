import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { BuildkiteConnectionMethod } from "../../models/providers/buildkite/buildkite-connection-enums";
import {
  BuildkiteConnectionApiTokenCredentialsSchema,
  ValidateBuildkiteConnectionCredentialsSchema
} from "../../models/providers/buildkite/buildkite-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseBuildkiteConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Buildkite)
});

export const SanitizedBuildkiteConnectionSchema = z.discriminatedUnion("method", [
  BaseBuildkiteConnectionSchema.extend({
    method: z.literal(BuildkiteConnectionMethod.ApiToken),
    credentials: BuildkiteConnectionApiTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Buildkite]} (API Token)` }))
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
