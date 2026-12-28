import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateServiceNowConnectionSchema,
  SanitizedServiceNowConnectionSchema,
  UpdateServiceNowConnectionSchema
} from "./schemas/servicenow-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerServiceNowConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.ServiceNow,
    server,
    sanitizedResponseSchema: SanitizedServiceNowConnectionSchema,
    createSchema: CreateServiceNowConnectionSchema,
    updateSchema: UpdateServiceNowConnectionSchema
  });
};
