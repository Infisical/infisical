import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateFireworksConnectionSchema,
  SanitizedFireworksConnectionSchema,
  UpdateFireworksConnectionSchema
} from "../models/providers/fireworks/fireworks-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerFireworksConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Fireworks,
    server,
    sanitizedResponseSchema: SanitizedFireworksConnectionSchema,
    createSchema: CreateFireworksConnectionSchema,
    updateSchema: UpdateFireworksConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/service-accounts`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listFireworksServiceAccounts",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          serviceAccounts: z
            .object({
              name: z.string(),
              displayName: z.string(),
              email: z.string().optional(),
              role: z.string(),
              serviceAccount: z.boolean(),
              state: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const serviceAccounts = await services.providers.fireworks.listServiceAccounts(connectionId, req.actor);

      return { serviceAccounts };
    }
  });
};
