import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateWinRMConnectionSchema,
  SanitizedWinRMConnectionSchema,
  UpdateWinRMConnectionSchema
} from "./schemas/winrm-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerWinRMConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.WinRM,
    server,
    sanitizedResponseSchema: SanitizedWinRMConnectionSchema,
    createSchema: CreateWinRMConnectionSchema,
    updateSchema: UpdateWinRMConnectionSchema
  });
};
