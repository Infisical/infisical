import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateQoveryConnectionSchema,
  SanitizedQoveryConnectionSchema,
  UpdateQoveryConnectionSchema
} from "../models/providers/qovery/qovery-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerQoveryConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Qovery,
    server,
    sanitizedResponseSchema: SanitizedQoveryConnectionSchema,
    createSchema: CreateQoveryConnectionSchema,
    updateSchema: UpdateQoveryConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use (sync destination dropdowns)
  const qoveryResourceListSchema = z.object({ id: z.string(), name: z.string() }).array();

  server.route({
    method: "GET",
    url: "/:connectionId/organizations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listQoveryOrganizations",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: qoveryResourceListSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      return services.providers.qovery.listOrganizations(connectionId, req.actor);
    }
  });

  server.route({
    method: "GET",
    url: "/:connectionId/organizations/:organizationId/projects",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listQoveryProjects",
      params: z.object({
        connectionId: z.string().uuid(),
        organizationId: z.string().uuid()
      }),
      response: {
        200: qoveryResourceListSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, organizationId } = req.params;

      return services.providers.qovery.listProjects(connectionId, organizationId, req.actor);
    }
  });

  server.route({
    method: "GET",
    url: "/:connectionId/projects/:projectId/environments",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listQoveryEnvironments",
      params: z.object({
        connectionId: z.string().uuid(),
        projectId: z.string()
      }),
      response: {
        200: qoveryResourceListSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, projectId } = req.params;

      return services.providers.qovery.listEnvironments(connectionId, projectId, req.actor);
    }
  });
};
