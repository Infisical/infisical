import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateNetScalerConnectionSchema,
  SanitizedNetScalerConnectionSchema,
  UpdateNetScalerConnectionSchema
} from "../models/providers/netscaler/netscaler-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
