import { AppConnectionProvider } from "../../ce/models/app-connection-enums";
import { registerAppConnectionEndpoints } from "../../ce/router/app-connection-endpoints";
import { TAppConnectionRouterServices } from "../../ce/router/types";
import {
  CreateOracleDBConnectionSchema,
  SanitizedOracleDBConnectionSchema,
  UpdateOracleDBConnectionSchema
} from "../models/providers/oracledb/oracledb-connection-schemas";

export const registerOracleDBConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.OracleDB,
    server,
    sanitizedResponseSchema: SanitizedOracleDBConnectionSchema,
    createSchema: CreateOracleDBConnectionSchema,
    updateSchema: UpdateOracleDBConnectionSchema
  });
};
