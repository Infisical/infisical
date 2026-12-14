import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateDNSMadeEasyConnectionSchema,
  SanitizedDNSMadeEasyConnectionSchema,
  UpdateDNSMadeEasyConnectionSchema
} from "../models/providers/dns-made-easy/dns-made-easy-connection-schema";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerDNSMadeEasyConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.DNSMadeEasy,
    server,
    sanitizedResponseSchema: SanitizedDNSMadeEasyConnectionSchema,
    createSchema: CreateDNSMadeEasyConnectionSchema,
    updateSchema: UpdateDNSMadeEasyConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/dns-made-easy-zones`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listDnsMadeEasyZones",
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
      const zones = await services.providers.dnsMadeEasy.listZones(connectionId, req.actor);
      return zones;
    }
  });
};
