import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateChecklyConnectionSchema,
  SanitizedChecklyConnectionSchema,
  UpdateChecklyConnectionSchema
} from "../models/providers/checkly/checkly-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerChecklyConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Checkly,
    server,
    sanitizedResponseSchema: SanitizedChecklyConnectionSchema,
    createSchema: CreateChecklyConnectionSchema,
    updateSchema: UpdateChecklyConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/accounts`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listChecklyAccounts",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          accounts: z
            .object({
              name: z.string(),
              id: z.string(),
              runtimeId: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const accounts = await services.providers.checkly.listAccounts(connectionId, req.actor);

      return { accounts };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/accounts/:accountId/groups`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listChecklyGroups",
      params: z.object({
        connectionId: z.string().uuid(),
        accountId: z.string()
      }),
      response: {
        200: z.object({
          groups: z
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

      const groups = await services.providers.checkly.listGroups(connectionId, accountId, req.actor);

      return { groups };
    }
  });
};
