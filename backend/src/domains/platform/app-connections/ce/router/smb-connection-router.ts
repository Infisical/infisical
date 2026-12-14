import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateSmbConnectionSchema,
  SanitizedSmbConnectionSchema,
  UpdateSmbConnectionSchema
} from "../models/providers/smb/smb-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
