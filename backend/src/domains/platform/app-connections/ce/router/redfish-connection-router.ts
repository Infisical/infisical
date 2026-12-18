import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateRedfishConnectionSchema,
  SanitizedRedfishConnectionSchema,
  UpdateRedfishConnectionSchema
} from "./schemas/redfish-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerRedfishConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Redfish,
    server,
    sanitizedResponseSchema: SanitizedRedfishConnectionSchema,
    createSchema: CreateRedfishConnectionSchema,
    updateSchema: UpdateRedfishConnectionSchema
  });
};
