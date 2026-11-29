import { z } from "zod";

import { AccessScope } from "@app/db/schemas";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

// The project role routes are Projects' (EE) router; this one still needs Secrets' folder-grant permission.
export const registerProjectPermissionsRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/:projectId/permissions",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getProjectPermissionsV1",
      params: z.object({
        projectId: z.string().trim()
      }),
      response: {
        200: z.object({
          data: z.object({
            memberships: z
              .object({
                id: z.string(),
                actorGroupId: z.string().nullish(),
                actorUserId: z.string().nullish(),
                roles: z
                  .object({
                    role: z.string()
                  })
                  .array()
              })
              .array(),
            assumedPrivilegeDetails: z
              .object({
                actorId: z.string(),
                actorType: z.string(),
                actorName: z.string(),
                actorEmail: z.string().optional()
              })
              .optional(),
            permissions: z.any().array()
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { permissions, memberships, assumedPrivilegeDetails } = await server.services.role.getUserPermission({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Project,
          projectId: req.params.projectId,
          orgId: req.actor.orgId
        }
      });

      return {
        data: {
          permissions,
          memberships,
          assumedPrivilegeDetails
        }
      };
    }
  });
};
