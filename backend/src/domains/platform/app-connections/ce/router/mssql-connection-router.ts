import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateMsSqlConnectionSchema,
  SanitizedMsSqlConnectionSchema,
  UpdateMsSqlConnectionSchema
} from "../models/providers/mssql/mssql-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
