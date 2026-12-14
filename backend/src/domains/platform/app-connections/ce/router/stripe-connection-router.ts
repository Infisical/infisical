import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateStripeConnectionSchema,
  SanitizedStripeConnectionSchema,
  UpdateStripeConnectionSchema
} from "../models/providers/stripe/stripe-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerStripeConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Stripe,
    server,
    sanitizedResponseSchema: SanitizedStripeConnectionSchema,
    createSchema: CreateStripeConnectionSchema,
    updateSchema: UpdateStripeConnectionSchema
  });
};
