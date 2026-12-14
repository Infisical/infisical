import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateZabbixConnectionSchema,
  SanitizedZabbixConnectionSchema,
  UpdateZabbixConnectionSchema
} from "../models/providers/zabbix/zabbix-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerZabbixConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Zabbix,
    server,
    sanitizedResponseSchema: SanitizedZabbixConnectionSchema,
    createSchema: CreateZabbixConnectionSchema,
    updateSchema: UpdateZabbixConnectionSchema
  });

  // The following endpoints are for internal Infisical App use only and not part of the public API
  server.route({
    method: "GET",
    url: `/:connectionId/hosts`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listZabbixHosts",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            hostId: z.string(),
            host: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const hosts = await services.providers.zabbix.listHosts(connectionId, req.actor);
      return hosts;
    }
  });
};
