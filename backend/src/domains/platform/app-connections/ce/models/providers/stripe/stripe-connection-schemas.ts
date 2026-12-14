import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { StripeConnectionMethod } from "./stripe-connection-enums";

export const StripeConnectionOAuthCredentialsSchema = z.object({
  code: z.string().trim().min(1, "OAuth code required").max(500)
});

// The refresh token is how each operation proves the app is still installed, and it is single-use,
// so every refresh rewrites it. Only the account ID is ever returned to clients.
export const StripeConnectionOAuthOutputCredentialsSchema = z.object({
  accountId: z.string().trim(),
  refreshToken: z.string()
});

const BaseStripeConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Stripe)
});

export const StripeConnectionSchema = z.intersection(
  BaseStripeConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(StripeConnectionMethod.OAuth),
      credentials: StripeConnectionOAuthOutputCredentialsSchema
    })
  ])
);

export const SanitizedStripeConnectionSchema = z.discriminatedUnion("method", [
  BaseStripeConnectionSchema.extend({
    method: z.literal(StripeConnectionMethod.OAuth),
    credentials: StripeConnectionOAuthOutputCredentialsSchema.pick({ accountId: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Stripe]} (OAuth)` }))
]);

export const ValidateStripeConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(StripeConnectionMethod.OAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.Stripe).method),
    credentials: StripeConnectionOAuthCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Stripe).credentials
    )
  })
]);

export const CreateStripeConnectionSchema = ValidateStripeConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Stripe)
);

export const UpdateStripeConnectionSchema = z
  .object({
    credentials: StripeConnectionOAuthCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Stripe).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Stripe));

export const StripeConnectionListItemSchema = z
  .object({
    name: z.literal("Stripe"),
    app: z.literal(AppConnectionProvider.Stripe),
    methods: z.nativeEnum(StripeConnectionMethod).array(),
    oauthClientId: z.string().optional(),
    oauthAuthorizeUrl: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Stripe] }));
