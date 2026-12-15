import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateLinearConnectionSchema,
  SanitizedLinearConnectionSchema,
  UpdateLinearConnectionSchema
} from "./schemas/linear-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerLinearConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Linear,
    server,
    sanitizedResponseSchema: SanitizedLinearConnectionSchema,
    createSchema: CreateLinearConnectionSchema,
    updateSchema: UpdateLinearConnectionSchema
  });
};
