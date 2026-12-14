import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateExternalInfisicalConnectionSchema,
  SanitizedExternalInfisicalConnectionSchema,
  UpdateExternalInfisicalConnectionSchema
} from "../models/providers/external-infisical/external-infisical-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

const RemoteProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  environments: z.array(z.object({ id: z.string(), name: z.string(), slug: z.string() }))
});

const RemoteEnvironmentFolderTreeSchema = z.record(
  z.string(),
  z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    folders: z.array(z.object({ id: z.string(), name: z.string(), path: z.string() }))
  })
);

export const registerExternalInfisicalConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.ExternalInfisical,
    server,
    sanitizedResponseSchema: SanitizedExternalInfisicalConnectionSchema,
    createSchema: CreateExternalInfisicalConnectionSchema,
    updateSchema: UpdateExternalInfisicalConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listExternalInfisicalProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          projects: RemoteProjectSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const projects = await services.providers.externalInfisical.listProjects(connectionId, req.actor);
      return { projects };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/projects/:projectId/environment-folder-tree`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getExternalInfisicalEnvironmentFolderTree",
      params: z.object({
        connectionId: z.string().uuid(),
        projectId: z.string()
      }),
      response: {
        200: RemoteEnvironmentFolderTreeSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, projectId } = req.params;
      return services.providers.externalInfisical.getEnvironmentFolderTree(connectionId, projectId, req.actor);
    }
  });
};
