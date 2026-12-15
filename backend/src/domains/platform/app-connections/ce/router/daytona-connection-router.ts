import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateDaytonaConnectionSchema,
  SanitizedDaytonaConnectionSchema,
  UpdateDaytonaConnectionSchema
} from "./schemas/daytona-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerDaytonaConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Daytona,
    server,
    sanitizedResponseSchema: SanitizedDaytonaConnectionSchema,
    createSchema: CreateDaytonaConnectionSchema,
    updateSchema: UpdateDaytonaConnectionSchema
  });
};
