import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateF5BigIpConnectionSchema,
  SanitizedF5BigIpConnectionSchema,
  UpdateF5BigIpConnectionSchema
} from "./schemas/f5-big-ip-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerF5BigIpConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.F5BigIp,
    server,
    sanitizedResponseSchema: SanitizedF5BigIpConnectionSchema,
    createSchema: CreateF5BigIpConnectionSchema,
    updateSchema: UpdateF5BigIpConnectionSchema
  });
};
