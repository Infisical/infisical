import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateVercelConnectionSchema,
  SanitizedVercelConnectionSchema,
  UpdateVercelConnectionSchema
} from "../models/providers/vercel/vercel-connection-schemas";
import { VercelOrgWithApps } from "../models/providers/vercel/vercel-connection-types";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerVercelConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Vercel,
    server,
    sanitizedResponseSchema: SanitizedVercelConnectionSchema,
    createSchema: CreateVercelConnectionSchema,
    updateSchema: UpdateVercelConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listVercelProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        projectSearch: z.string().optional()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            slug: z.string(),
            apps: z
              .object({
                id: z.string(),
                name: z.string(),
                envs: z
                  .object({
                    id: z.string(),
                    slug: z.string(),
                    type: z.string(),
                    target: z.array(z.string()).optional(),
                    description: z.string().optional(),
                    createdAt: z.number().optional(),
                    updatedAt: z.number().optional()
                  })
                  .array()
                  .optional(),
                previewBranches: z.array(z.string()).optional()
              })
              .array()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { projectSearch } = req.query;

      const projects: VercelOrgWithApps[] = await services.providers.vercel.listProjects(
        connectionId,
        req.actor,
        projectSearch
      );

      return projects;
    }
  });
};
