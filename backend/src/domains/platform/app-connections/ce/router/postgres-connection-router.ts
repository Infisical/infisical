import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreatePostgresConnectionSchema,
  SanitizedPostgresConnectionSchema,
  UpdatePostgresConnectionSchema
} from "./schemas/postgres-connection-schemas";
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
