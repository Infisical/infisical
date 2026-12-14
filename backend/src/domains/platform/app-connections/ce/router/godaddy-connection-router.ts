import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateGoDaddyConnectionSchema,
  SanitizedGoDaddyConnectionSchema,
  UpdateGoDaddyConnectionSchema
} from "../models/providers/godaddy/godaddy-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
