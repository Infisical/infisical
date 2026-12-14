import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateNetlifyConnectionSchema,
  SanitizedNetlifyConnectionSchema,
  UpdateNetlifyConnectionSchema
} from "../models/providers/netlify/netlify-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerNetlifyConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Netlify,
    server,
    sanitizedResponseSchema: SanitizedNetlifyConnectionSchema,
    createSchema: CreateNetlifyConnectionSchema,
    updateSchema: UpdateNetlifyConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/accounts`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listNetlifyAccounts",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          accounts: z
            .object({
              name: z.string(),
              id: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const accounts = await services.providers.netlify.listAccounts(connectionId, req.actor);

      return { accounts };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/accounts/:accountId/sites`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listNetlifySites",
      params: z.object({
        connectionId: z.string().uuid(),
        accountId: z.string()
      }),
      response: {
        200: z.object({
          sites: z
            .object({
              name: z.string(),
              id: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, accountId } = req.params;

      const sites = await services.providers.netlify.listSites(connectionId, req.actor, accountId);

      return { sites };
    }
  });
};
