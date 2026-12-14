import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateDevinConnectionSchema,
  SanitizedDevinConnectionSchema,
  UpdateDevinConnectionSchema
} from "../models/providers/devin/devin-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerDevinConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Devin,
    server,
    sanitizedResponseSchema: SanitizedDevinConnectionSchema,
    createSchema: CreateDevinConnectionSchema,
    updateSchema: UpdateDevinConnectionSchema
  });
};
