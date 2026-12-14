import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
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

const BaseHerokuConnectionSchema = BaseAppConnectionSchema.extend({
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

export const SanitizedHerokuConnectionSchema = z.discriminatedUnion("method", [
  BaseHerokuConnectionSchema.extend({
    method: z.literal(HerokuConnectionMethod.AuthToken),
    credentials: HerokuConnectionAuthTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Heroku]} (Auth Token)` })),
  BaseHerokuConnectionSchema.extend({
    method: z.literal(HerokuConnectionMethod.OAuth),
    credentials: HerokuConnectionOAuthOutputCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Heroku]} (OAuth)` }))
]);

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

export const CreateHerokuConnectionSchema = ValidateHerokuConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Heroku)
);

export const UpdateHerokuConnectionSchema = z
  .object({
    credentials: z
      .union([
        HerokuConnectionAuthTokenCredentialsSchema,
        HerokuConnectionOAuthOutputCredentialsSchema,
        HerokuConnectionRefreshTokenCredentialsSchema,
        HerokuConnectionOAuthCredentialsSchema
      ])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.Heroku).credentials)
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Heroku));

export const HerokuConnectionListItemSchema = z
  .object({
    name: z.literal("Heroku"),
    app: z.literal(AppConnectionProvider.Heroku),
    methods: z.nativeEnum(HerokuConnectionMethod).array(),
    oauthClientId: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Heroku] }));
