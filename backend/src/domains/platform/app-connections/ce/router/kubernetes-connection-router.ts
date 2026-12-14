import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateKubernetesConnectionSchema,
  SanitizedKubernetesConnectionSchema,
  UpdateKubernetesConnectionSchema
} from "../models/providers/kubernetes/kubernetes-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
