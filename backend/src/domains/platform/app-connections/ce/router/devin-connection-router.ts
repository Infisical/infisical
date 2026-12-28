import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateDevinConnectionSchema,
  SanitizedDevinConnectionSchema,
  UpdateDevinConnectionSchema
} from "./schemas/devin-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerDevinConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Devin,
    server,
    sanitizedResponseSchema: SanitizedDevinConnectionSchema,
    createSchema: CreateDevinConnectionSchema,
    updateSchema: UpdateDevinConnectionSchema
  });
};
