import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateSentinelOneConnectionSchema,
  SanitizedSentinelOneConnectionSchema,
  UpdateSentinelOneConnectionSchema
} from "./schemas/sentinelone-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerSentinelOneConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.SentinelOne,
    server,
    sanitizedResponseSchema: SanitizedSentinelOneConnectionSchema,
    createSchema: CreateSentinelOneConnectionSchema,
    updateSchema: UpdateSentinelOneConnectionSchema
  });
};
