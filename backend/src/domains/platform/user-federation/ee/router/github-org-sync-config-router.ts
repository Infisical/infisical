import { z } from "zod";

import { GithubOrgSyncConfigsSchema } from "@app/db/schemas";
import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { githubOrgSyncChangesOf } from "../services/github-org-sync/sync-changes";
import { GithubOrgNameCreateSchema, GithubOrgNamePatchSchema } from "./github-org-sync-schema";
import { recordGithubOrgSyncAudits } from "./helpers/github-org-sync-audits";
import { TGithubOrgSyncConfigRouterDeps } from "./types";

const SanitizedGithubOrgSyncSchema = GithubOrgSyncConfigsSchema.pick({
  isActive: true,
  id: true,
  createdAt: true,
  updatedAt: true,
  orgId: true,
  githubOrgName: true
});

// Mounted at /api/v1/github-org-sync-config.
export const registerGithubOrgSyncConfigRouter = async (
  server: FastifyZodProvider,
  { githubOrgSyncService, auditLogRecorderService, telemetry }: TGithubOrgSyncConfigRouterDeps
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
        event: TelemetryEventType.GitHubOrgSyncConfigured,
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
        event: TelemetryEventType.GitHubOrgSyncUpdated,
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
        event: TelemetryEventType.GitHubOrgSyncDeleted,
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

  server.route({
    url: "/sync-all-teams",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      operationId: "syncAllGithubOrgTeams",
      response: {
        200: z.object({
          totalUsers: z.number(),
          errors: z.array(z.string()),
          createdTeams: z.array(z.string()),
          updatedTeams: z.array(z.string()),
          removedMemberships: z.number(),
          syncDuration: z.number()
        })
      }
    },
    handler: async (req) => {
      let result;
      try {
        result = await githubOrgSyncService.syncAllTeams(req.actor);
      } catch (error) {
        await recordGithubOrgSyncAudits(auditLogRecorderService, req.actor, {
          report: githubOrgSyncChangesOf(error),
          syncTrigger: "manual"
        });
        throw error;
      }
      await recordGithubOrgSyncAudits(auditLogRecorderService, req.actor, { report: result, syncTrigger: "manual" });

      telemetry.record(req, {
        event: TelemetryEventType.GitHubOrgSyncExecuted,
        organizationId: req.actor.orgId,
        properties: {
          totalUsers: result.totalUsers,
          createdTeams: result.createdTeams.length,
          updatedTeams: result.updatedTeams.length,
          syncDuration: result.syncDuration
        }
      });

      return {
        totalUsers: result.totalUsers,
        errors: result.errors,
        createdTeams: result.createdTeams,
        updatedTeams: result.updatedTeams,
        removedMemberships: result.removedMemberships,
        syncDuration: result.syncDuration
      };
    }
  });
};
