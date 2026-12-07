import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TProjectPermissionsService } from "../services/project-permissions/service";

export type TProjectPermissionsRouterDeps = {
  projectPermissionsService: TProjectPermissionsService;
};

// Mounted at /api/v1/projects.
export const registerProjectPermissionsRouter = async (
  server: FastifyZodProvider,
  { projectPermissionsService }: TProjectPermissionsRouterDeps
) => {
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
      const data = await projectPermissionsService.getMyPermissions({
        actor: req.actor,
        projectId: req.params.projectId
      });
      return { data };
    }
  });
};
