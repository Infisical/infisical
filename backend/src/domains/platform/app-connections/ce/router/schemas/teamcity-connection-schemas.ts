import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { TeamCityConnectionMethod } from "../../models/providers/teamcity/teamcity-connection-enums";
import {
  TeamCityConnectionAccessTokenCredentialsSchema,
  ValidateTeamCityConnectionCredentialsSchema
} from "../../models/providers/teamcity/teamcity-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseTeamCityConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.TeamCity) });

export const SanitizedTeamCityConnectionSchema = z.discriminatedUnion("method", [
  BaseTeamCityConnectionSchema.extend({
    method: z.literal(TeamCityConnectionMethod.AccessToken),
    credentials: TeamCityConnectionAccessTokenCredentialsSchema.pick({
      instanceUrl: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.TeamCity]} (Access Token)` }))
]);

export const CreateTeamCityConnectionSchema = ValidateTeamCityConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.TeamCity)
);

export const UpdateTeamCityConnectionSchema = z
  .object({
    credentials: TeamCityConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.TeamCity).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.TeamCity));

export const TeamCityConnectionListItemSchema = z
  .object({
    name: z.literal("TeamCity"),
    app: z.literal(AppConnectionProvider.TeamCity),
    methods: z.nativeEnum(TeamCityConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.TeamCity] }));
