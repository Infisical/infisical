import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateDigitalOceanConnectionSchema,
  SanitizedDigitalOceanConnectionSchema,
  UpdateDigitalOceanConnectionSchema
} from "../models/providers/digital-ocean/digital-ocean-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerDigitalOceanConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.DigitalOcean,
    server,
    createSchema: CreateDigitalOceanConnectionSchema,
    updateSchema: UpdateDigitalOceanConnectionSchema,
    sanitizedResponseSchema: SanitizedDigitalOceanConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/apps`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listDigitalOceanApps",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          apps: z
            .object({
              id: z.string(),
              spec: z.object({
                name: z.string()
              })
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const apps = await services.providers.digitalOcean.listApps(connectionId, req.actor);

      return { apps };
    }
  });
};
