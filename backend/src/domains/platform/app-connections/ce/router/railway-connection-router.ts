import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateRailwayConnectionSchema,
  SanitizedRailwayConnectionSchema,
  UpdateRailwayConnectionSchema
} from "../models/providers/railway/railway-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerRailwayConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Railway,
    server,
    sanitizedResponseSchema: SanitizedRailwayConnectionSchema,
    createSchema: CreateRailwayConnectionSchema,
    updateSchema: UpdateRailwayConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listRailwayProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          projects: z
            .object({
              name: z.string(),
              id: z.string(),
              services: z.array(
                z.object({
                  name: z.string(),
                  id: z.string()
                })
              ),
              environments: z.array(
                z.object({
                  name: z.string(),
                  id: z.string()
                })
              )
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const projects = await services.providers.railway.listProjects(connectionId, req.actor);

      return { projects };
    }
  });
};
