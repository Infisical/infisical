import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { EventType, TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import type { TGitHubAppsService } from "../services/github-apps/service";
import { GitHubAppSummarySchema, InitiateGitHubManifestSchema } from "./schemas/github-app-schemas";

export type TGitHubAppRouterServices = {
  gitHubAppsService: TGitHubAppsService;
  auditLogRecorderService: TAuditLogRecorderService;
  // Exists only once the server's services do. The manifest callback has no session, so it rebuilds the user's
  // actor from the state it signed at initiate.
  actorContextService: Pick<TActorContextService<TActorContext>, "forSession">;
};

export const registerGitHubAppRouter = async (
  server: FastifyZodProvider,
  { gitHubAppsService, auditLogRecorderService, actorContextService }: TGitHubAppRouterServices
) => {
  server.route({
    method: "POST",
    url: "/manifest/initiate",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    schema: {
      body: InitiateGitHubManifestSchema,
      response: {
        200: z.object({
          state: z.string(),
          manifest: z.record(z.unknown()),
          githubActionUrl: z.string()
        })
      }
    },
    handler: async (req) => gitHubAppsService.initiateManifestCreation(req.body, req.actor)
  });

  server.route({
    method: "GET",
    url: "/manifest/callback",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      querystring: z.object({
        code: z.string().trim().min(1),
        state: z.string().trim().min(1)
      })
    },
    handler: async (req, reply) => {
      const { redirectUrl, gitHubApp, actor } = await gitHubAppsService.handleManifestCallback({
        code: req.query.code,
        state: req.query.state,
        sessionActorFor: (principal, orgId) => actorContextService.forSession({ principal, orgId })
      });

      await auditLogRecorderService.record(actor, {
        ...(gitHubApp.projectId ? { projectId: gitHubApp.projectId } : {}),
        ipAddress: req.auditLogInfo.ipAddress,
        userAgent: req.auditLogInfo.userAgent,
        userAgentType: req.auditLogInfo.userAgentType,
        event: {
          type: EventType.CREATE_GITHUB_APP,
          metadata: {
            gitHubAppId: gitHubApp.id ?? "",
            name: gitHubApp.name,
            appId: gitHubApp.appId,
            slug: gitHubApp.slug,
            owner: gitHubApp.owner,
            host: gitHubApp.host,
            instanceType: gitHubApp.instanceType ?? "cloud",
            projectId: gitHubApp.projectId
          }
        }
      });

      return reply.redirect(redirectUrl);
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      querystring: z.object({
        projectId: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          gitHubApps: GitHubAppSummarySchema.array()
        })
      }
    },
    handler: async (req) => ({ gitHubApps: await gitHubAppsService.listGitHubApps(req.actor, req.query.projectId) })
  });

  server.route({
    method: "DELETE",
    url: "/:id",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    schema: {
      params: z.object({
        id: z.string().uuid()
      }),
      response: {
        200: z.object({
          gitHubApp: GitHubAppSummarySchema
        })
      }
    },
    handler: async (req) => {
      const gitHubApp = await gitHubAppsService.deleteGitHubApp(req.params.id, req.actor);

      await auditLogRecorderService.record(req.actor, {
        ...(gitHubApp.projectId ? { projectId: gitHubApp.projectId } : {}),
        event: {
          type: EventType.DELETE_GITHUB_APP,
          metadata: {
            gitHubAppId: req.params.id,
            name: gitHubApp.name,
            appId: gitHubApp.appId,
            slug: gitHubApp.slug,
            projectId: gitHubApp.projectId
          }
        }
      });

      return { gitHubApp };
    }
  });
};
