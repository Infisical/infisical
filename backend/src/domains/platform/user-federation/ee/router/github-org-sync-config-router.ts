import { z } from "zod";

import { GithubOrgSyncConfigsSchema } from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { GithubOrgNameCreateSchema, GithubOrgNamePatchSchema } from "./github-org-sync-schema";
import { TGithubOrgSyncConfigRouterDeps } from "./types";

const SanitizedGithubOrgSyncSchema = GithubOrgSyncConfigsSchema.pick({
  isActive: true,
  id: true,
  createdAt: true,
  updatedAt: true,
  orgId: true,
  githubOrgName: true
});

// Mounted at /api/v1/github-org-sync-config beside the legacy router, which keeps the team sync route.
export const registerGithubOrgSyncConfigRouter = async (
  server: FastifyZodProvider,
  { githubOrgSyncService, telemetry }: TGithubOrgSyncConfigRouterDeps
) => {
  server.route({
    url: "/",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      operationId: "createGithubOrgSyncConfig",
      body: z.object({
        githubOrgName: GithubOrgNameCreateSchema,
        githubOrgAccessToken: z.string().trim().max(1000).optional(),
        isActive: z.boolean().default(false)
      }),
      response: {
        200: z.object({
          githubOrgSyncConfig: SanitizedGithubOrgSyncSchema
        })
      }
    },
    handler: async (req) => {
      const githubOrgSyncConfig = await githubOrgSyncService.createConfig({
        actor: req.actor,
        githubOrgName: req.body.githubOrgName,
        githubOrgAccessToken: req.body.githubOrgAccessToken,
        isActive: req.body.isActive
      });

      telemetry.record(req, {
        event: PostHogEventTypes.GitHubOrgSyncConfigured,
        organizationId: req.actor.orgId,
        properties: { githubOrgName: req.body.githubOrgName, isActive: req.body.isActive }
      });

      return { githubOrgSyncConfig };
    }
  });

  server.route({
    url: "/",
    method: "PATCH",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      operationId: "updateGithubOrgSyncConfig",
      body: z
        .object({
          githubOrgName: GithubOrgNamePatchSchema,
          githubOrgAccessToken: z.string().trim().max(1000),
          isActive: z.boolean()
        })
        .partial(),
      response: {
        200: z.object({
          githubOrgSyncConfig: SanitizedGithubOrgSyncSchema
        })
      }
    },
    handler: async (req) => {
      const githubOrgSyncConfig = await githubOrgSyncService.updateConfig({
        actor: req.actor,
        githubOrgName: req.body.githubOrgName,
        githubOrgAccessToken: req.body.githubOrgAccessToken,
        isActive: req.body.isActive
      });

      telemetry.record(req, {
        event: PostHogEventTypes.GitHubOrgSyncUpdated,
        organizationId: req.actor.orgId,
        properties: {
          githubOrgName: githubOrgSyncConfig.githubOrgName,
          isActive: githubOrgSyncConfig.isActive ?? undefined
        }
      });

      return { githubOrgSyncConfig };
    }
  });

  server.route({
    url: "/",
    method: "DELETE",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      operationId: "deleteGithubOrgSyncConfig",
      response: {
        200: z.object({
          githubOrgSyncConfig: SanitizedGithubOrgSyncSchema
        })
      }
    },
    handler: async (req) => {
      const githubOrgSyncConfig = await githubOrgSyncService.deleteConfig(req.actor);

      telemetry.record(req, {
        event: PostHogEventTypes.GitHubOrgSyncDeleted,
        organizationId: req.actor.orgId,
        properties: {
          githubOrgName: githubOrgSyncConfig.githubOrgName
        }
      });

      return { githubOrgSyncConfig };
    }
  });

  server.route({
    url: "/",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    schema: {
      operationId: "getGithubOrgSyncConfig",
      response: {
        200: z.object({
          githubOrgSyncConfig: SanitizedGithubOrgSyncSchema
        })
      }
    },
    handler: async (req) => {
      const githubOrgSyncConfig = await githubOrgSyncService.getConfig(req.actor);

      return { githubOrgSyncConfig };
    }
  });
};
