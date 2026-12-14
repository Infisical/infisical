import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateHerokuConnectionSchema,
  SanitizedHerokuConnectionSchema,
  UpdateHerokuConnectionSchema
} from "../models/providers/heroku/heroku-connection-schemas";
import { THerokuApp } from "../models/providers/heroku/heroku-connection-types";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerHerokuConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Heroku,
    server,
    sanitizedResponseSchema: SanitizedHerokuConnectionSchema,
    createSchema: CreateHerokuConnectionSchema,
    updateSchema: UpdateHerokuConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/apps`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listHerokuApps",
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

      const apps: THerokuApp[] = await services.providers.heroku.listApps(connectionId, req.actor);

      return apps;
    }
  });
};
