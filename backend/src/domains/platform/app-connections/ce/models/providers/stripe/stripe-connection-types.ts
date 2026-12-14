import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateStripeConnectionSchema,
  StripeConnectionOAuthOutputCredentialsSchema,
  StripeConnectionSchema,
  ValidateStripeConnectionCredentialsSchema
} from "./stripe-connection-schemas";

export type TStripeConnection = z.infer<typeof StripeConnectionSchema>;

export type TStripeConnectionCredentials = z.infer<typeof StripeConnectionOAuthOutputCredentialsSchema>;

export type TStripeConnectionInput = z.infer<typeof CreateStripeConnectionSchema> & {
  app: AppConnectionProvider.Stripe;
};

export type TValidateStripeConnectionCredentialsSchema = typeof ValidateStripeConnectionCredentialsSchema;

export type TStripeConnectionConfig = DiscriminativePick<TStripeConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
