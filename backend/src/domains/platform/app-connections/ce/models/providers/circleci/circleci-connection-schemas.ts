import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { CircleCIConnectionMethod } from "./circleci-connection-enums";

export const CircleCIConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required"),
  host: z.string().trim().optional()
});

const BaseCircleCIConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.CircleCI) });

export const CircleCIConnectionSchema = BaseCircleCIConnectionSchema.extend({
  method: z.literal(CircleCIConnectionMethod.ApiToken),
  credentials: CircleCIConnectionAccessTokenCredentialsSchema
});

export const SanitizedCircleCIConnectionSchema = z.discriminatedUnion("method", [
  BaseCircleCIConnectionSchema.extend({
    method: z.literal(CircleCIConnectionMethod.ApiToken),
    credentials: CircleCIConnectionAccessTokenCredentialsSchema.pick({ host: true })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.CircleCI]} (Personal Access Token)` })
  )
]);

export const ValidateCircleCIConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(CircleCIConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.CircleCI).method),
    credentials: CircleCIConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.CircleCI).credentials
    )
  })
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
