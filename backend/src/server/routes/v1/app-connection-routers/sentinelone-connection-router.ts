import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  CreateSentinelOneConnectionSchema,
  SanitizedSentinelOneConnectionSchema,
  UpdateSentinelOneConnectionSchema
} from "@app/services/app-connection/sentinelone";

import { registerAppConnectionEndpoints } from "./app-connection-endpoints";

export const registerSentinelOneConnectionRouter = async (server: FastifyZodProvider) => {
  registerAppConnectionEndpoints({
    app: AppConnection.SentinelOne,
    server,
    sanitizedResponseSchema: SanitizedSentinelOneConnectionSchema,
    createSchema: CreateSentinelOneConnectionSchema,
    updateSchema: UpdateSentinelOneConnectionSchema
  });
};
