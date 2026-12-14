import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateZeroSslConnectionSchema,
  SanitizedZeroSslConnectionSchema,
  UpdateZeroSslConnectionSchema
} from "../models/providers/zerossl/zerossl-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
