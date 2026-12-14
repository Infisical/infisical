import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateGitHubRadarConnectionSchema,
  SanitizedGitHubRadarConnectionSchema,
  UpdateGitHubRadarConnectionSchema
} from "../models/providers/github-radar/github-radar-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerGitHubRadarConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.GitHubRadar,
    server,
    sanitizedResponseSchema: SanitizedGitHubRadarConnectionSchema,
    createSchema: CreateGitHubRadarConnectionSchema,
    updateSchema: UpdateGitHubRadarConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/repositories`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGitHubRadarRepositories",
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

      const repositories = await services.providers.githubRadar.listRepositories(connectionId, req.actor);

      return { repositories };
    }
  });
};
