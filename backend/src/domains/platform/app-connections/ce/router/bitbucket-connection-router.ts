import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateBitbucketConnectionSchema,
  SanitizedBitbucketConnectionSchema,
  UpdateBitbucketConnectionSchema
} from "../models/providers/bitbucket/bitbucket-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerBitbucketConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Bitbucket,
    server,
    sanitizedResponseSchema: SanitizedBitbucketConnectionSchema,
    createSchema: CreateBitbucketConnectionSchema,
    updateSchema: UpdateBitbucketConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/workspaces`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listBitbucketWorkspaces",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        search: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          workspaces: z.object({ slug: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId },
        query: { search }
      } = req;

      const workspaces = await services.providers.bitbucket.listWorkspaces(connectionId, req.actor, search);

      return { workspaces };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/repositories`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listBitbucketRepositories",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        workspaceSlug: z.string().min(1).max(255),
        search: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          repositories: z.object({ slug: z.string(), full_name: z.string(), uuid: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId },
        query: { workspaceSlug, search }
      } = req;

      const repositories = await services.providers.bitbucket.listRepositories(
        { connectionId, workspaceSlug },
        req.actor,
        search
      );

      return { repositories };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/environments`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listBitbucketEnvironments",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        workspaceSlug: z.string().min(1).max(255),
        repositorySlug: z.string().min(1).max(255)
      }),
      response: {
        200: z.object({
          environments: z.object({ slug: z.string(), name: z.string(), uuid: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId },
        query: { workspaceSlug, repositorySlug }
      } = req;

      const environments = await services.providers.bitbucket.listEnvironments(
        { connectionId, workspaceSlug, repositorySlug },
        req.actor
      );

      return { environments };
    }
  });
};
