import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateRedisConnectionSchema,
  SanitizedRedisConnectionSchema,
  UpdateRedisConnectionSchema
} from "../models/providers/redis/redis-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
