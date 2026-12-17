import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateRfc2136ConnectionSchema,
  SanitizedRfc2136ConnectionSchema,
  UpdateRfc2136ConnectionSchema
} from "./schemas/rfc2136-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerRfc2136ConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Rfc2136,
    server,
    sanitizedResponseSchema: SanitizedRfc2136ConnectionSchema,
    createSchema: CreateRfc2136ConnectionSchema,
    updateSchema: UpdateRfc2136ConnectionSchema
  });
};
