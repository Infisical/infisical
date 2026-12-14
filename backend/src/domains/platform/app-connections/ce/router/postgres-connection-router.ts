import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreatePostgresConnectionSchema,
  SanitizedPostgresConnectionSchema,
  UpdatePostgresConnectionSchema
} from "../models/providers/postgres/postgres-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerPostgresConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Postgres,
    server,
    sanitizedResponseSchema: SanitizedPostgresConnectionSchema,
    createSchema: CreatePostgresConnectionSchema,
    updateSchema: UpdatePostgresConnectionSchema
  });
};
