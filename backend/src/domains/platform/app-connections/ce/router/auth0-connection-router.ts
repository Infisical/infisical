import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateAuth0ConnectionSchema,
  SanitizedAuth0ConnectionSchema,
  UpdateAuth0ConnectionSchema
} from "../models/providers/auth0/auth0-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerAuth0ConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Auth0,
    server,
    sanitizedResponseSchema: SanitizedAuth0ConnectionSchema,
    createSchema: CreateAuth0ConnectionSchema,
    updateSchema: UpdateAuth0ConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/clients`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAuth0Clients",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          clients: z.object({ name: z.string(), id: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const clients = await services.providers.auth0.listClients(connectionId, req.actor);

      return { clients };
    }
  });
};
