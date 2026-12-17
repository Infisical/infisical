import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { TravisCIConnectionMethod } from "./travis-ci-connection-enums";

export const TravisCIConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required").describe(AppConnections.CREDENTIALS.TRAVISCI.apiToken)
});

export const BaseTravisCIConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.TravisCI)
});

export const TravisCIConnectionSchema = BaseTravisCIConnectionSchema.extend({
  method: z.literal(TravisCIConnectionMethod.ApiToken),
  credentials: TravisCIConnectionAccessTokenCredentialsSchema
});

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
