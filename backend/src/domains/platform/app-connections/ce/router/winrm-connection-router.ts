import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateWinRMConnectionSchema,
  SanitizedWinRMConnectionSchema,
  UpdateWinRMConnectionSchema
} from "../models/providers/winrm/winrm-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
