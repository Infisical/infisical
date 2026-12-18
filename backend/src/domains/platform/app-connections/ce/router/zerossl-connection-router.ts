import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateZeroSslConnectionSchema,
  SanitizedZeroSslConnectionSchema,
  UpdateZeroSslConnectionSchema
} from "./schemas/zerossl-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerZeroSslConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.ZeroSSL,
    server,
    sanitizedResponseSchema: SanitizedZeroSslConnectionSchema,
    createSchema: CreateZeroSslConnectionSchema,
    updateSchema: UpdateZeroSslConnectionSchema
  });
};
