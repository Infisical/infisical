import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateLinearConnectionSchema,
  SanitizedLinearConnectionSchema,
  UpdateLinearConnectionSchema
} from "../models/providers/linear/linear-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
