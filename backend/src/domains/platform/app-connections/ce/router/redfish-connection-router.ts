import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateRedfishConnectionSchema,
  SanitizedRedfishConnectionSchema,
  UpdateRedfishConnectionSchema
} from "../models/providers/redfish/redfish-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
