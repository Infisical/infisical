import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateNorthflankConnectionSchema,
  SanitizedNorthflankConnectionSchema,
  UpdateNorthflankConnectionSchema
} from "../models/providers/northflank/northflank-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerNorthflankConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Northflank,
    server,
    sanitizedResponseSchema: SanitizedNorthflankConnectionSchema,
    createSchema: CreateNorthflankConnectionSchema,
    updateSchema: UpdateNorthflankConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listNorthflankProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          projects: z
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
      const projects = await services.providers.northflank.listProjects(connectionId, req.actor);
      return { projects };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/projects/:projectId/secret-groups`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listNorthflankSecretGroups",
      params: z.object({
        connectionId: z.string().uuid(),
        projectId: z.string()
      }),
      response: {
        200: z.object({
          secretGroups: z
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
      const { connectionId, projectId } = req.params;
      const secretGroups = await services.providers.northflank.listSecretGroups(connectionId, projectId, req.actor);
      return { secretGroups };
    }
  });
};
