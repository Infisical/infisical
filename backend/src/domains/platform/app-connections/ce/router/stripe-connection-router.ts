import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateStripeConnectionSchema,
  SanitizedStripeConnectionSchema,
  UpdateStripeConnectionSchema
} from "./schemas/stripe-connection-schemas";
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
