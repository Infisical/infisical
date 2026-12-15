import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { StripeConnectionMethod } from "../../models/providers/stripe/stripe-connection-enums";
import {
  StripeConnectionOAuthCredentialsSchema,
  StripeConnectionOAuthOutputCredentialsSchema,
  ValidateStripeConnectionCredentialsSchema
} from "../../models/providers/stripe/stripe-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseStripeConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Stripe)
});

export const SanitizedStripeConnectionSchema = z.discriminatedUnion("method", [
  BaseStripeConnectionSchema.extend({
    method: z.literal(StripeConnectionMethod.OAuth),
    credentials: StripeConnectionOAuthOutputCredentialsSchema.pick({ accountId: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Stripe]} (OAuth)` }))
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
