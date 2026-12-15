import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateVenafiTppConnectionSchema,
  SanitizedVenafiTppConnectionSchema,
  UpdateVenafiTppConnectionSchema
} from "./schemas/venafi-tpp-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerVenafiTppConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.VenafiTpp,
    server,
    sanitizedResponseSchema: SanitizedVenafiTppConnectionSchema,
    createSchema: CreateVenafiTppConnectionSchema,
    updateSchema: UpdateVenafiTppConnectionSchema
  });
};
