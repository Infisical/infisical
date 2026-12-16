import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { VercelConnectionMethod } from "./vercel-connection-enums";

export const VercelConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required").describe(AppConnections.CREDENTIALS.VERCEL.apiToken)
});

export const BaseVercelConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Vercel)
});

export const VercelConnectionSchema = BaseVercelConnectionSchema.extend({
  method: z.literal(VercelConnectionMethod.ApiToken),
  credentials: VercelConnectionAccessTokenCredentialsSchema
});

export const ValidateVercelConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(VercelConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Vercel).method),
    credentials: VercelConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Vercel).credentials
    )
  })
]);
