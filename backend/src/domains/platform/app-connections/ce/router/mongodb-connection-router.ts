import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateMongoDBConnectionSchema,
  SanitizedMongoDBConnectionSchema,
  UpdateMongoDBConnectionSchema
} from "../models/providers/mongodb/mongodb-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
