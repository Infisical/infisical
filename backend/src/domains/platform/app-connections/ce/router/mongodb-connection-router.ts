import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateMongoDBConnectionSchema,
  SanitizedMongoDBConnectionSchema,
  UpdateMongoDBConnectionSchema
} from "./schemas/mongodb-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerMongoDBConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.MongoDB,
    server,
    sanitizedResponseSchema: SanitizedMongoDBConnectionSchema,
    createSchema: CreateMongoDBConnectionSchema,
    updateSchema: UpdateMongoDBConnectionSchema
  });
};
