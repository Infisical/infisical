import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateAzureClientSecretsConnectionSchema,
  SanitizedAzureClientSecretsConnectionSchema,
  UpdateAzureClientSecretsConnectionSchema
} from "../models/providers/azure-client-secrets/azure-client-secrets-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerAzureClientSecretsConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.AzureClientSecrets,
    server,
    sanitizedResponseSchema: SanitizedAzureClientSecretsConnectionSchema,
    createSchema: CreateAzureClientSecretsConnectionSchema,
    updateSchema: UpdateAzureClientSecretsConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/clients`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAzureClientSecretsClients",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          clients: z.object({ name: z.string(), id: z.string(), appId: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const clients = await services.providers.azureClientSecrets.listApps(connectionId, req.actor);

      return { clients };
    }
  });
};
