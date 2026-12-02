import { z } from "zod";

import { ProjectMembershipsSchema } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { isUserSessionAuth } from "@app/server/plugins/auth/inject-identity";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedProjectSchema } from "@app/server/routes/sanitizedSchemas";

import { TProjectsRouterDeps } from "./types";

// An org admin's view of every project of the org, and taking admin access to one. Mounted at
// /api/v1/organization-admin.
export const registerOrgAdminProjectRouter = async (
  server: FastifyZodProvider,
  { projectMembershipService, projectAccessNotifier, auditLogRecorderService }: TProjectsRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/projects",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOrganizationProjects",
      querystring: z.object({
        search: z.string().optional(),
        offset: z.coerce.number().default(0),
        limit: z.coerce.number().max(100).default(50)
      }),
      response: {
        200: z.object({
          projects: SanitizedProjectSchema.array(),
          count: z.coerce.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { projects, count } = await projectMembershipService.listOrgProjects({
        limit: req.query.limit,
        offset: req.query.offset,
        search: req.query.search,
        actor: req.actor
      });
      return { projects: projects.map((project) => project.toJSON()), count };
    }
  });

  server.route({
    method: "POST",
    url: "/projects/:projectId/grant-admin-access",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "grantOrganizationAdminProjectAccess",
      params: z.object({
        projectId: z.string()
      }),
      response: {
        200: z.object({
          membership: ProjectMembershipsSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { membership, isNewMember, project } = await projectMembershipService.grantAdminAccessAsOrgAdmin({
        actor: req.actor,
        projectId: req.params.projectId
      });
      if (isNewMember) {
        await projectAccessNotifier.notifyOrgAdminSelfGrant({ project, orgAdminUserId: req.actor.principal.id });
      }
      if (isUserSessionAuth(req.auth)) {
        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.ORG_ADMIN_ACCESS_PROJECT,
            metadata: {
              projectId: req.params.projectId,
              projectName: project.name,
              username: req.auth.user.username,
              email: req.auth.user.email || "",
              userId: req.auth.userId
            }
          },
          projectId: req.params.projectId
        });
      }

      const { roles: _roles, ...row } = membership.toJSON();
      return { membership: { ...row, userId: req.actor.id, projectId: req.params.projectId } };
    }
  });
};
