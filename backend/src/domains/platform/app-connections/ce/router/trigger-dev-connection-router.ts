import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateTriggerDevConnectionSchema,
  SanitizedTriggerDevConnectionSchema,
  UpdateTriggerDevConnectionSchema
} from "../models/providers/trigger-dev/trigger-dev-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerTriggerDevConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.TriggerDev,
    server,
    sanitizedResponseSchema: SanitizedTriggerDevConnectionSchema,
    createSchema: CreateTriggerDevConnectionSchema,
    updateSchema: UpdateTriggerDevConnectionSchema
  });

  // The following endpoints are for internal Infisical App use only and not part of the public API
  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listTriggerDevProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            organization: z.object({
              id: z.string(),
              name: z.string(),
              slug: z.string()
            })
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const projects = await services.providers.triggerDev.listProjects(connectionId, req.actor);
      return projects;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/environments`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listTriggerDevEnvironments",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        projectRef: z.string().trim().min(1)
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            slug: z.string(),
            type: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { projectRef } = req.query;
      const environments = await services.providers.triggerDev.listEnvironments(connectionId, projectRef, req.actor);
      return environments;
    }
  });
};
