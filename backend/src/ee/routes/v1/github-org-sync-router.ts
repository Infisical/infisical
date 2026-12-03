import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { writeLimit } from "@app/server/config/rateLimiter";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

export const registerGithubOrgSyncRouter = async (server: FastifyZodProvider) => {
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
      const result = await server.services.githubOrgSync.syncAllTeams({
        orgPermission: req.actor,
        auditLogInfo: req.auditLogInfo
      });

      void server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.GitHubOrgSyncExecuted,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: {
            totalUsers: result.totalUsers,
            createdTeams: result.createdTeams.length,
            updatedTeams: result.updatedTeams.length,
            syncDuration: result.syncDuration
          }
        })
        .catch(() => {});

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
