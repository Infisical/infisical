import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  CreateZeroSslConnectionSchema,
  SanitizedZeroSslConnectionSchema,
  UpdateZeroSslConnectionSchema
} from "@app/services/app-connection/zerossl";

import { registerAppConnectionEndpoints } from "./app-connection-endpoints";

export const registerZeroSslConnectionRouter = async (server: FastifyZodProvider) => {
  registerAppConnectionEndpoints({
    app: AppConnection.ZeroSSL,
    server,
    sanitizedResponseSchema: SanitizedZeroSslConnectionSchema,
    createSchema: CreateZeroSslConnectionSchema,
    updateSchema: UpdateZeroSslConnectionSchema
  });
};
