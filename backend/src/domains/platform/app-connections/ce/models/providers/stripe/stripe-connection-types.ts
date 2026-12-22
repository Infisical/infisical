import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  StripeConnectionOAuthOutputCredentialsSchema,
  StripeConnectionSchema,
  ValidateStripeConnectionCredentialsSchema
} from "./stripe-connection-schemas";

export type TStripeConnection = z.infer<typeof StripeConnectionSchema>;

export type TStripeConnectionCredentials = z.infer<typeof StripeConnectionOAuthOutputCredentialsSchema>;

export type TStripeConnectionInput = z.infer<typeof ValidateStripeConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Stripe;
  };

export type TValidateStripeConnectionCredentialsSchema = typeof ValidateStripeConnectionCredentialsSchema;

export type TStripeConnectionConfig = DiscriminativePick<TStripeConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
