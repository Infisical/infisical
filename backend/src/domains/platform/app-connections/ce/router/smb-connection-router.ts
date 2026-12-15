import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateSmbConnectionSchema,
  SanitizedSmbConnectionSchema,
  UpdateSmbConnectionSchema
} from "./schemas/smb-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerSmbConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.SMB,
    server,
    sanitizedResponseSchema: SanitizedSmbConnectionSchema,
    createSchema: CreateSmbConnectionSchema,
    updateSchema: UpdateSmbConnectionSchema
  });
};
