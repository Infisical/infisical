import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateRedisConnectionSchema,
  SanitizedRedisConnectionSchema,
  UpdateRedisConnectionSchema
} from "./schemas/redis-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerRedisConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Redis,
    server,
    sanitizedResponseSchema: SanitizedRedisConnectionSchema,
    createSchema: CreateRedisConnectionSchema,
    updateSchema: UpdateRedisConnectionSchema
  });
};
