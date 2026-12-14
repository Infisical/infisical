import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateClickHouseConnectionSchema,
  SanitizedClickHouseConnectionSchema,
  UpdateClickHouseConnectionSchema
} from "../models/providers/clickhouse/clickhouse-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerClickHouseConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.ClickHouse,
    server,
    sanitizedResponseSchema: SanitizedClickHouseConnectionSchema,
    createSchema: CreateClickHouseConnectionSchema,
    updateSchema: UpdateClickHouseConnectionSchema
  });
};
