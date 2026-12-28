import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateDopplerConnectionSchema,
  SanitizedDopplerConnectionSchema,
  UpdateDopplerConnectionSchema
} from "./schemas/doppler-connection-schema";
import { TAppConnectionRouterServices } from "./types";

export const registerDopplerConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Doppler,
    server,
    sanitizedResponseSchema: SanitizedDopplerConnectionSchema,
    createSchema: CreateDopplerConnectionSchema,
    updateSchema: UpdateDopplerConnectionSchema
  });
};
