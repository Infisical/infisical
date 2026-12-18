import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateSshConnectionSchema,
  SanitizedSshConnectionSchema,
  UpdateSshConnectionSchema
} from "./schemas/ssh-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerSshConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.SSH,
    server,
    sanitizedResponseSchema: SanitizedSshConnectionSchema,
    createSchema: CreateSshConnectionSchema,
    updateSchema: UpdateSshConnectionSchema
  });
};
