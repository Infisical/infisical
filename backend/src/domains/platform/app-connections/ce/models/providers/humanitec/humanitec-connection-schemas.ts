import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { HumanitecConnectionMethod } from "./humanitec-connection-enums";

export const HumanitecConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required")
});

export const BaseHumanitecConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Humanitec)
});

export const HumanitecConnectionSchema = BaseHumanitecConnectionSchema.extend({
  method: z.literal(HumanitecConnectionMethod.ApiToken),
  credentials: HumanitecConnectionAccessTokenCredentialsSchema
});

export const ValidateHumanitecConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(HumanitecConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Humanitec).method),
    credentials: HumanitecConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Humanitec).credentials
    )
  })
]);
