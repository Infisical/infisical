import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { TravisCIConnectionMethod } from "../../models/providers/travis-ci/travis-ci-connection-enums";
import {
  TravisCIConnectionAccessTokenCredentialsSchema,
  ValidateTravisCIConnectionCredentialsSchema
} from "../../models/providers/travis-ci/travis-ci-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseTravisCIConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.TravisCI)
});

export const SanitizedTravisCIConnectionSchema = z.discriminatedUnion("method", [
  BaseTravisCIConnectionSchema.extend({
    method: z.literal(TravisCIConnectionMethod.ApiToken),
    credentials: TravisCIConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.TravisCI]} (API Token)` }))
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
