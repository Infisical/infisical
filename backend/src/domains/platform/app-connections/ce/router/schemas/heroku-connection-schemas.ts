import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { HerokuConnectionMethod } from "../../models/providers/heroku/heroku-connection-enums";
import {
  HerokuConnectionAuthTokenCredentialsSchema,
  HerokuConnectionOAuthCredentialsSchema,
  HerokuConnectionOAuthOutputCredentialsSchema,
  HerokuConnectionRefreshTokenCredentialsSchema,
  ValidateHerokuConnectionCredentialsSchema,
  BaseHerokuConnectionSchema
} from "../../models/providers/heroku/heroku-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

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
