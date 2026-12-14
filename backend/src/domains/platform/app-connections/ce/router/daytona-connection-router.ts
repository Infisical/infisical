import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateDaytonaConnectionSchema,
  SanitizedDaytonaConnectionSchema,
  UpdateDaytonaConnectionSchema
} from "../models/providers/daytona/daytona-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
