import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreatePowerDnsConnectionSchema,
  SanitizedPowerDnsConnectionSchema,
  UpdatePowerDnsConnectionSchema
} from "../models/providers/powerdns/powerdns-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerPowerDnsConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.PowerDns,
    server,
    sanitizedResponseSchema: SanitizedPowerDnsConnectionSchema,
    createSchema: CreatePowerDnsConnectionSchema,
    updateSchema: UpdatePowerDnsConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/zones`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listPowerDnsZones",
      params: z.object({
        connectionId: z.string().uuid().describe("The ID of the PowerDNS Connection to list zones from.")
      }),
      response: {
        200: z
          .object({
            id: z.string().describe("The PowerDNS zone ID."),
            name: z.string().describe("The name of the PowerDNS zone.")
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const zones = await services.providers.powerDns.listZones(connectionId, req.actor);
      return zones;
    }
  });
};
