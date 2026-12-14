import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateSshConnectionSchema,
  SanitizedSshConnectionSchema,
  UpdateSshConnectionSchema
} from "../models/providers/ssh/ssh-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
