import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateMySqlConnectionSchema,
  SanitizedMySqlConnectionSchema,
  UpdateMySqlConnectionSchema
} from "./schemas/mysql-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerMySqlConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.MySql,
    server,
    sanitizedResponseSchema: SanitizedMySqlConnectionSchema,
    createSchema: CreateMySqlConnectionSchema,
    updateSchema: UpdateMySqlConnectionSchema
  });
};
