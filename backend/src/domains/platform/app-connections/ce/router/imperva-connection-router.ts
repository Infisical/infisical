import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateImpervaConnectionSchema,
  SanitizedImpervaConnectionSchema,
  UpdateImpervaConnectionSchema
} from "./schemas/imperva-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerImpervaConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Imperva,
    server,
    sanitizedResponseSchema: SanitizedImpervaConnectionSchema,
    createSchema: CreateImpervaConnectionSchema,
    updateSchema: UpdateImpervaConnectionSchema
  });
};
