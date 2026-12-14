import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateOctopusDeployConnectionSchema,
  SanitizedOctopusDeployConnectionSchema,
  UpdateOctopusDeployConnectionSchema
} from "../models/providers/octopus-deploy/octopus-deploy-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerOctopusDeployConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.OctopusDeploy,
    server,
    sanitizedResponseSchema: SanitizedOctopusDeployConnectionSchema,
    createSchema: CreateOctopusDeployConnectionSchema,
    updateSchema: UpdateOctopusDeployConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/spaces`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOctopusDeploySpaces",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            slug: z.string(),
            isDefault: z.boolean()
          })
        )
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const spaces = await services.providers.octopusDeploy.listSpaces(connectionId, req.actor);

      return spaces;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOctopusDeployProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        spaceId: z.string().min(1, "Space ID is required")
      }),
      response: {
        200: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            slug: z.string()
          })
        )
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { spaceId } = req.query;

      const projects = await services.providers.octopusDeploy.listProjects(connectionId, spaceId, req.actor);

      return projects;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/scope-values`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getOctopusDeployScopeValues",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        spaceId: z.string().min(1, "Space ID is required"),
        projectId: z.string().min(1, "Project ID is required")
      }),
      response: {
        200: z.object({
          environments: z
            .object({
              id: z.string(),
              name: z.string()
            })
            .array(),
          roles: z
            .object({
              id: z.string(),
              name: z.string()
            })
            .array(),
          machines: z
            .object({
              id: z.string(),
              name: z.string()
            })
            .array(),
          processes: z
            .object({
              id: z.string(),
              name: z.string()
            })
            .array(),
          actions: z
            .object({
              id: z.string(),
              name: z.string()
            })
            .array(),
          channels: z
            .object({
              id: z.string(),
              name: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { spaceId, projectId } = req.query;

      const scopeValues = await services.providers.octopusDeploy.getScopeValues(
        connectionId,
        spaceId,
        projectId,
        req.actor
      );

      if (!scopeValues) {
        throw new RuleViolationError({ message: "Unable to get Octopus Deploy scope values" });
      }

      return scopeValues;
    }
  });
};
