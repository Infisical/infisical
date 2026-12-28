import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateGoDaddyConnectionSchema,
  SanitizedGoDaddyConnectionSchema,
  UpdateGoDaddyConnectionSchema
} from "./schemas/godaddy-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerGoDaddyConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.GoDaddy,
    server,
    sanitizedResponseSchema: SanitizedGoDaddyConnectionSchema,
    createSchema: CreateGoDaddyConnectionSchema,
    updateSchema: UpdateGoDaddyConnectionSchema
  });
};
