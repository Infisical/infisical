import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  CreateKubernetesConnectionSchema,
  SanitizedKubernetesConnectionSchema,
  UpdateKubernetesConnectionSchema
} from "@app/services/app-connection/kubernetes";

import { registerAppConnectionEndpoints } from "./app-connection-endpoints";

export const registerKubernetesConnectionRouter = async (server: FastifyZodProvider) => {
  registerAppConnectionEndpoints({
    app: AppConnection.Kubernetes,
    server,
    sanitizedResponseSchema: SanitizedKubernetesConnectionSchema,
    createSchema: CreateKubernetesConnectionSchema,
    updateSchema: UpdateKubernetesConnectionSchema
  });
};
