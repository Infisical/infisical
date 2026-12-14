import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateServiceNowConnectionSchema,
  SanitizedServiceNowConnectionSchema,
  UpdateServiceNowConnectionSchema
} from "../models/providers/servicenow/servicenow-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
