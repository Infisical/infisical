import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateSentinelOneConnectionSchema,
  SanitizedSentinelOneConnectionSchema,
  UpdateSentinelOneConnectionSchema
} from "../models/providers/sentinelone/sentinelone-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
