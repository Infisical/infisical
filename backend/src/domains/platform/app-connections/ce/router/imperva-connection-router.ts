import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateImpervaConnectionSchema,
  SanitizedImpervaConnectionSchema,
  UpdateImpervaConnectionSchema
} from "../models/providers/imperva/imperva-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
