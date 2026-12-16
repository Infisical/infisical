import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BaseStripeConnectionSchema = BaseAppConnectionSchema.extend({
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
