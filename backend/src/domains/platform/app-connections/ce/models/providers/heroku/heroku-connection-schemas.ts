import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { HerokuConnectionMethod } from "./heroku-connection-enums";

export const HerokuConnectionAuthTokenCredentialsSchema = z.object({
  authToken: z.string().trim().min(1, "Auth Token required").startsWith("HRKU-", "Token must start with 'HRKU-")
});

export const HerokuConnectionOAuthCredentialsSchema = z.object({
  code: z.string().trim().min(1, "OAuth code required")
});

export const HerokuConnectionOAuthOutputCredentialsSchema = z.object({
  authToken: z.string().trim(),
  refreshToken: z.string().trim(),
  expiresAt: z.date()
});

// Schema for refresh token input during initial setup
export const HerokuConnectionRefreshTokenCredentialsSchema = z.object({
  refreshToken: z.string().trim().min(1, "Refresh token required")
});

export const BaseHerokuConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Heroku)
});

export const HerokuConnectionSchema = z.intersection(
  BaseHerokuConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(HerokuConnectionMethod.AuthToken),
      credentials: HerokuConnectionAuthTokenCredentialsSchema
    }),
    z.object({
      method: z.literal(HerokuConnectionMethod.OAuth),
      credentials: HerokuConnectionOAuthOutputCredentialsSchema
    })
  ])
);

export const ValidateHerokuConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(HerokuConnectionMethod.AuthToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Heroku).method),
    credentials: HerokuConnectionAuthTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Heroku).credentials
    )
  }),
  z.object({
    method: z
      .literal(HerokuConnectionMethod.OAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.Heroku).method),
    credentials: z
      .union([
        HerokuConnectionOAuthCredentialsSchema,
        HerokuConnectionRefreshTokenCredentialsSchema,
        HerokuConnectionOAuthOutputCredentialsSchema
      ])
      .describe(AppConnections.CREATE(AppConnectionProvider.Heroku).credentials)
  })
]);
