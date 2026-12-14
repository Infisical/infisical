import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateDopplerConnectionSchema,
  SanitizedDopplerConnectionSchema,
  UpdateDopplerConnectionSchema
} from "../models/providers/doppler/doppler-connection-schema";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
