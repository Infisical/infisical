import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateAzureDnsConnectionSchema,
  SanitizedAzureDnsConnectionSchema,
  UpdateAzureDnsConnectionSchema
} from "../models/providers/azure-dns/azure-dns-connection-schema";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerAzureDnsConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.AzureDNS,
    server,
    sanitizedResponseSchema: SanitizedAzureDnsConnectionSchema,
    createSchema: CreateAzureDnsConnectionSchema,
    updateSchema: UpdateAzureDnsConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/azure-dns-zones`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAzureDnsZones",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const zones = await services.providers.azureDns.listZones(connectionId, req.actor);
      return zones;
    }
  });
};
