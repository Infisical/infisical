import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateTravisCIConnectionSchema,
  SanitizedTravisCIConnectionSchema,
  UpdateTravisCIConnectionSchema
} from "../models/providers/travis-ci/travis-ci-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerTravisCIConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.TravisCI,
    server,
    sanitizedResponseSchema: SanitizedTravisCIConnectionSchema,
    createSchema: CreateTravisCIConnectionSchema,
    updateSchema: UpdateTravisCIConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/repositories`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listTravisCIRepositories",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            slug: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const repositories = await services.providers.travisCI.listRepositories(connectionId, req.actor);

      return repositories;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/branches`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listTravisCIBranches",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        repositoryId: z.string().min(1, "Repository ID is required")
      }),
      response: {
        200: z
          .object({
            name: z.string(),
            isDefault: z.boolean()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { repositoryId } = req.query;

      const branches = await services.providers.travisCI.listBranches(connectionId, repositoryId, req.actor);

      return branches;
    }
  });
};
