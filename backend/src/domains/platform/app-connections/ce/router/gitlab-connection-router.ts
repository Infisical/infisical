import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnections } from "../models/app-connection-api-docs";
import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateGitLabConnectionSchema,
  SanitizedGitLabConnectionSchema,
  UpdateGitLabConnectionSchema
} from "../models/providers/gitlab/gitlab-connection-schemas";
import {
  TGitLabGroup,
  TGitLabProject,
  TGitLabServiceAccount
} from "../models/providers/gitlab/gitlab-connection-types";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerGitLabConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.GitLab,
    server,
    sanitizedResponseSchema: SanitizedGitLabConnectionSchema,
    createSchema: CreateGitLabConnectionSchema,
    updateSchema: UpdateGitLabConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGitLabProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        search: z.string().trim().max(255).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { search, limit } = req.query;

      const projects: TGitLabProject[] = await services.providers.gitlab.listProjects(
        connectionId,
        req.actor,
        search,
        limit
      );

      return projects;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/groups`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGitLabGroups",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        search: z.string().trim().max(255).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            fullName: z.string(),
            fullPath: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { search, limit } = req.query;

      const groups: TGitLabGroup[] = await services.providers.gitlab.listGroups(connectionId, req.actor, search, limit);

      return groups;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/groups/:groupId/service-accounts`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGitLabGroupServiceAccounts",
      params: z.object({
        connectionId: z.string().uuid().describe(AppConnections.GITLAB.LIST_GROUP_SERVICE_ACCOUNTS.connectionId),
        groupId: z
          .string()
          .trim()
          .max(20)
          .regex(/^\d+$/, "Group ID must be a numeric GitLab group ID")
          .describe(AppConnections.GITLAB.LIST_GROUP_SERVICE_ACCOUNTS.groupId)
      }),
      response: {
        200: z
          .object({
            id: z.string().describe(AppConnections.GITLAB.LIST_GROUP_SERVICE_ACCOUNTS.id),
            username: z.string().describe(AppConnections.GITLAB.LIST_GROUP_SERVICE_ACCOUNTS.username),
            name: z.string().describe(AppConnections.GITLAB.LIST_GROUP_SERVICE_ACCOUNTS.name)
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, groupId } = req.params;

      const serviceAccounts: TGitLabServiceAccount[] = await services.providers.gitlab.listGroupServiceAccounts(
        connectionId,
        groupId,
        req.actor
      );

      return serviceAccounts;
    }
  });
};
