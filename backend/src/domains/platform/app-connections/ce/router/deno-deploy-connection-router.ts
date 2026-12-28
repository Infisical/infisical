import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnections } from "../models/app-connection-api-docs";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateDenoDeployConnectionSchema,
  SanitizedDenoDeployConnectionSchema,
  UpdateDenoDeployConnectionSchema
} from "./schemas/deno-deploy-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerDenoDeployConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.DenoDeploy,
    server,
    sanitizedResponseSchema: SanitizedDenoDeployConnectionSchema,
    createSchema: CreateDenoDeployConnectionSchema,
    updateSchema: UpdateDenoDeployConnectionSchema
  });

  // The following endpoints are for internal Infisical App use only and not part of the public API
  server.route({
    method: "GET",
    url: `/:connectionId/apps`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listDenoDeployApps",
      params: z.object({
        connectionId: z.string().uuid().describe(AppConnections.DENO_DEPLOY.LIST_APPS.connectionId)
      }),
      response: {
        200: z.object({
          apps: z
            .object({
              id: z.string().describe(AppConnections.DENO_DEPLOY.LIST_APPS.id),
              slug: z.string().describe(AppConnections.DENO_DEPLOY.LIST_APPS.slug)
            })
            .array()
            .describe(AppConnections.DENO_DEPLOY.LIST_APPS.apps)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const apps = await services.providers.denoDeploy.listApps(connectionId, req.actor);
      return { apps };
    }
  });
};
