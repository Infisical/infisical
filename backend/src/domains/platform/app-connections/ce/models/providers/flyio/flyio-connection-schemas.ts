import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { FlyioConnectionMethod } from "./flyio-connection-enums";

export const FlyioConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Access Token required")
    .max(1000)
    .startsWith("FlyV1", "Token must start with 'FlyV1'")
    .describe(AppConnections.CREDENTIALS.FLYIO.accessToken)
});

export const BaseFlyioConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Flyio)
});

export const FlyioConnectionSchema = BaseFlyioConnectionSchema.extend({
  method: z.literal(FlyioConnectionMethod.AccessToken),
  credentials: FlyioConnectionAccessTokenCredentialsSchema
});

export const ValidateFlyioConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(FlyioConnectionMethod.AccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Flyio).method),
    credentials: FlyioConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Flyio).credentials
    )
  })
]);
