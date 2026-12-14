import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateAzureEntraIdConnectionSchema,
  SanitizedAzureEntraIdConnectionSchema,
  UpdateAzureEntraIdConnectionSchema
} from "../models/providers/azure-entra-id/azure-entra-id-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerAzureEntraIdConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.AzureEntraId,
    server,
    sanitizedResponseSchema: SanitizedAzureEntraIdConnectionSchema,
    createSchema: CreateAzureEntraIdConnectionSchema,
    updateSchema: UpdateAzureEntraIdConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/scim-service-principals`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAzureEntraIdScimServicePrincipals",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        search: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          servicePrincipals: z.object({ id: z.string(), displayName: z.string(), appId: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { search } = req.query;

      const servicePrincipals = await services.providers.azureEntraId.listScimServicePrincipals(
        connectionId,
        req.actor,
        search
      );

      return { servicePrincipals };
    }
  });
};
