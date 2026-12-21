import { z } from "zod";

import { IAC_MANAGEMENT } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateGitHubIacConnectionSchema,
  SanitizedGitHubIacConnectionSchema,
  UpdateGitHubIacConnectionSchema
} from "./schemas/github-iac-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerGitHubIacConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.GitHubIac,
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
        connectionId: z.string().uuid().describe(IAC_MANAGEMENT.GITHUB_CONNECTION.connectionId)
      }),
      response: {
        200: z.object({
          repositories: z
            .object({
              id: z.number().describe(IAC_MANAGEMENT.GITHUB_CONNECTION.repositoryId),
              name: z.string().describe(IAC_MANAGEMENT.GITHUB_CONNECTION.repositoryName)
            })
            .array()
            .describe(IAC_MANAGEMENT.GITHUB_CONNECTION.repositories)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const repositories = await services.providers.githubIac.listRepositories(connectionId, req.actor);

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
        connectionId: z.string().uuid().describe(IAC_MANAGEMENT.GITHUB_CONNECTION.connectionId)
      }),
      querystring: z.object({
        repository: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Repository must look like owner/name")
          .max(256)
          .describe(IAC_MANAGEMENT.GITHUB_CONNECTION.repository)
      }),
      response: {
        200: z.object({
          branches: z
            .object({ name: z.string().describe(IAC_MANAGEMENT.GITHUB_CONNECTION.branchName) })
            .array()
            .describe(IAC_MANAGEMENT.GITHUB_CONNECTION.branches)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const branches = await services.providers.githubIac.listBranches(
        req.params.connectionId,
        req.query.repository,
        req.actor
      );

      return { branches };
    }
  });
};
