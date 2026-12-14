import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateMySqlConnectionSchema,
  SanitizedMySqlConnectionSchema,
  UpdateMySqlConnectionSchema
} from "../models/providers/mysql/mysql-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
