import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  CreateGitHubIacConnectionSchema,
  SanitizedGitHubIacConnectionSchema,
  UpdateGitHubIacConnectionSchema
} from "@app/services/app-connection/github-iac";

import { registerAppConnectionEndpoints } from "./app-connection-endpoints";

export const registerGitHubIacConnectionRouter = async (server: FastifyZodProvider) => {
  registerAppConnectionEndpoints({
    app: AppConnection.GitHubIac,
    server,
    sanitizedResponseSchema: SanitizedGitHubIacConnectionSchema,
    createSchema: CreateGitHubIacConnectionSchema,
    updateSchema: UpdateGitHubIacConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/repositories`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGitHubIacRepositories",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          repositories: z.object({ id: z.number(), name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const repositories = await server.services.appConnection.githubIac.listRepositories(connectionId, req.actor);

      return { repositories };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/branches`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGitHubIacBranches",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        repository: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Repository must look like owner/name")
          .max(256)
      }),
      response: {
        200: z.object({
          branches: z.object({ name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const branches = await server.services.appConnection.githubIac.listBranches(
        req.params.connectionId,
        req.query.repository,
        req.actor
      );

      return { branches };
    }
  });
};
