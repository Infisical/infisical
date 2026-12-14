import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateConvexConnectionSchema,
  SanitizedConvexConnectionSchema,
  UpdateConvexConnectionSchema
} from "../models/providers/convex/convex-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerConvexConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Convex,
    server,
    sanitizedResponseSchema: SanitizedConvexConnectionSchema,
    createSchema: CreateConvexConnectionSchema,
    updateSchema: UpdateConvexConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/deployments`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listConvexDeployments",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          deployments: z
            .object({
              name: z.string(),
              type: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const deployments = await services.providers.convex.listDeployments(connectionId, req.actor);

      return { deployments };
    }
  });
};
