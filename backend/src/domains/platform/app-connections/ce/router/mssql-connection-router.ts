import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateMsSqlConnectionSchema,
  SanitizedMsSqlConnectionSchema,
  UpdateMsSqlConnectionSchema
} from "./schemas/mssql-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerMsSqlConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.MsSql,
    server,
    sanitizedResponseSchema: SanitizedMsSqlConnectionSchema,
    createSchema: CreateMsSqlConnectionSchema,
    updateSchema: UpdateMsSqlConnectionSchema
  });
};
