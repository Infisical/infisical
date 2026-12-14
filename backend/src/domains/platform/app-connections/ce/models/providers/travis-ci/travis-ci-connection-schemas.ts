import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { TravisCIConnectionMethod } from "./travis-ci-connection-enums";

export const TravisCIConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required").describe(AppConnections.CREDENTIALS.TRAVISCI.apiToken)
});

const BaseTravisCIConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.TravisCI)
});

export const TravisCIConnectionSchema = BaseTravisCIConnectionSchema.extend({
  method: z.literal(TravisCIConnectionMethod.ApiToken),
  credentials: TravisCIConnectionAccessTokenCredentialsSchema
});

export const SanitizedTravisCIConnectionSchema = z.discriminatedUnion("method", [
  BaseTravisCIConnectionSchema.extend({
    method: z.literal(TravisCIConnectionMethod.ApiToken),
    credentials: TravisCIConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.TravisCI]} (API Token)` }))
]);

export const ValidateTravisCIConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(TravisCIConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.TravisCI).method),
    credentials: TravisCIConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.TravisCI).credentials
    )
  })
]);

export const CreateTravisCIConnectionSchema = ValidateTravisCIConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.TravisCI)
);

export const UpdateTravisCIConnectionSchema = z
  .object({
    credentials: TravisCIConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.TravisCI).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.TravisCI));

export const TravisCIConnectionListItemSchema = z
  .object({
    name: z.literal("Travis CI"),
    app: z.literal(AppConnectionProvider.TravisCI),
    methods: z.nativeEnum(TravisCIConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.TravisCI] }));
