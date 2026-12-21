import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { ConvexConnectionMethod } from "./convex-connection-enums";

export const ConvexConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Access Token required")
    .describe(AppConnections.CREDENTIALS.CONVEX.accessToken),
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Instance URL")
    .refine((url) => url.startsWith("https://"), "Instance URL must use HTTPS")
    .optional()
    .describe(AppConnections.CREDENTIALS.CONVEX.instanceUrl)
});

export const BaseConvexConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Convex)
});

export const ConvexConnectionSchema = BaseConvexConnectionSchema.extend({
  method: z.literal(ConvexConnectionMethod.PersonalAccessToken),
  credentials: ConvexConnectionAccessTokenCredentialsSchema
});

export const ValidateConvexConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(ConvexConnectionMethod.PersonalAccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Convex).method),
    credentials: ConvexConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Convex).credentials
    )
  })
]);
