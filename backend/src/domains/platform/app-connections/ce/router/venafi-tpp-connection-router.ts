import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateVenafiTppConnectionSchema,
  SanitizedVenafiTppConnectionSchema,
  UpdateVenafiTppConnectionSchema
} from "../models/providers/venafi-tpp/venafi-tpp-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
