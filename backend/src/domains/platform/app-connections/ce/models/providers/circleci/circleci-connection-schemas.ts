import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { CircleCIConnectionMethod } from "./circleci-connection-enums";

export const CircleCIConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required"),
  host: z.string().trim().optional()
});

export const BaseCircleCIConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.CircleCI)
});

export const CircleCIConnectionSchema = BaseCircleCIConnectionSchema.extend({
  method: z.literal(CircleCIConnectionMethod.ApiToken),
  credentials: CircleCIConnectionAccessTokenCredentialsSchema
});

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
