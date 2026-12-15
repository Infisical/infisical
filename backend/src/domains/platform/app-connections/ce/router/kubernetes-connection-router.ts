import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateKubernetesConnectionSchema,
  SanitizedKubernetesConnectionSchema,
  UpdateKubernetesConnectionSchema
} from "./schemas/kubernetes-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerKubernetesConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Kubernetes,
    server,
    sanitizedResponseSchema: SanitizedKubernetesConnectionSchema,
    createSchema: CreateKubernetesConnectionSchema,
    updateSchema: UpdateKubernetesConnectionSchema
  });
};
