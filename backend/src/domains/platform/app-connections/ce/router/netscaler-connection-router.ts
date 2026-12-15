import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateNetScalerConnectionSchema,
  SanitizedNetScalerConnectionSchema,
  UpdateNetScalerConnectionSchema
} from "./schemas/netscaler-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerNetScalerConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.NetScaler,
    server,
    sanitizedResponseSchema: SanitizedNetScalerConnectionSchema,
    createSchema: CreateNetScalerConnectionSchema,
    updateSchema: UpdateNetScalerConnectionSchema
  });
};
