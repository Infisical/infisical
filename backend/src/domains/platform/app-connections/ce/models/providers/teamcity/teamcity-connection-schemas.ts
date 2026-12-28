import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { TeamCityConnectionMethod } from "./teamcity-connection-enums";

export const TeamCityConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Access Token required")
    .describe(AppConnections.CREDENTIALS.TEAMCITY.accessToken),
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Instance URL")
    .min(1, "Instance URL required")
    .describe(AppConnections.CREDENTIALS.TEAMCITY.instanceUrl)
});

export const BaseTeamCityConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.TeamCity)
});

export const TeamCityConnectionSchema = BaseTeamCityConnectionSchema.extend({
  method: z.literal(TeamCityConnectionMethod.AccessToken),
  credentials: TeamCityConnectionAccessTokenCredentialsSchema
});

export const ValidateTeamCityConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(TeamCityConnectionMethod.AccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.TeamCity).method),
    credentials: TeamCityConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.TeamCity).credentials
    )
  })
]);
