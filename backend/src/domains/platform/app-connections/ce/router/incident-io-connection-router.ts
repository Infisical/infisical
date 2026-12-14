import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateIncidentIoConnectionSchema,
  SanitizedIncidentIoConnectionSchema,
  UpdateIncidentIoConnectionSchema
} from "../models/providers/incident-io/incident-io-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
