import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateOktaConnectionSchema,
  SanitizedOktaConnectionSchema,
  UpdateOktaConnectionSchema
} from "../models/providers/okta/okta-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerOktaConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Okta,
    server,
    sanitizedResponseSchema: SanitizedOktaConnectionSchema,
    createSchema: CreateOktaConnectionSchema,
    updateSchema: UpdateOktaConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/apps`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOktaApps",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          apps: z.object({ id: z.string(), label: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId }
      } = req;

      const apps = await services.providers.okta.listApps(connectionId, req.actor);
      return { apps };
    }
  });
};
