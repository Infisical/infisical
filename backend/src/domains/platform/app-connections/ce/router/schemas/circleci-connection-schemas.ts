import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { CircleCIConnectionMethod } from "../../models/providers/circleci/circleci-connection-enums";
import {
  CircleCIConnectionAccessTokenCredentialsSchema,
  ValidateCircleCIConnectionCredentialsSchema
} from "../../models/providers/circleci/circleci-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseCircleCIConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.CircleCI) });

export const SanitizedCircleCIConnectionSchema = z.discriminatedUnion("method", [
  BaseCircleCIConnectionSchema.extend({
    method: z.literal(CircleCIConnectionMethod.ApiToken),
    credentials: CircleCIConnectionAccessTokenCredentialsSchema.pick({ host: true })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.CircleCI]} (Personal Access Token)` })
  )
]);

export const CreateCircleCIConnectionSchema = ValidateCircleCIConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.CircleCI)
);

export const UpdateCircleCIConnectionSchema = z
  .object({
    credentials: CircleCIConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.CircleCI).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.CircleCI));

export const CircleCIConnectionListItemSchema = z
  .object({
    name: z.literal("CircleCI"),
    app: z.literal(AppConnectionProvider.CircleCI),
    methods: z.nativeEnum(CircleCIConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.CircleCI] }));
