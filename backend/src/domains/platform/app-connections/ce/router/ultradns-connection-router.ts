import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateUltraDNSConnectionSchema,
  SanitizedUltraDNSConnectionSchema,
  UpdateUltraDNSConnectionSchema
} from "../models/providers/ultradns/ultradns-connection-schema";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerUltraDNSConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.UltraDNS,
    server,
    sanitizedResponseSchema: SanitizedUltraDNSConnectionSchema,
    createSchema: CreateUltraDNSConnectionSchema,
    updateSchema: UpdateUltraDNSConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/ultradns-zones`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listUltraDnsZones",
      params: z.object({
        connectionId: z.string().uuid().describe("The ID of the UltraDNS Connection to list zones from.")
      }),
      response: {
        200: z
          .object({
            id: z.string().describe("The fully qualified name of the UltraDNS zone, used as its ID."),
            name: z.string().describe("The fully qualified name of the UltraDNS zone.")
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const zones = await services.providers.ultraDNS.listZones(connectionId, req.actor);
      return zones;
    }
  });
};
