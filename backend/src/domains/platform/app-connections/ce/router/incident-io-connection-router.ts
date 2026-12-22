import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateIncidentIoConnectionSchema,
  SanitizedIncidentIoConnectionSchema,
  UpdateIncidentIoConnectionSchema
} from "./schemas/incident-io-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerIncidentIoConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.IncidentIo,
    server,
    sanitizedResponseSchema: SanitizedIncidentIoConnectionSchema,
    createSchema: CreateIncidentIoConnectionSchema,
    updateSchema: UpdateIncidentIoConnectionSchema
  });
};
