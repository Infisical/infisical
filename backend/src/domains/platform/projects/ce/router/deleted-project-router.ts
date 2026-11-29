import { z } from "zod";

import { ProjectType } from "@app/db/schemas";
import { ApiDocsTags, PROJECTS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TProjectsRouterDeps } from "./types";

export const deletedBySchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("user"),
      id: z.string(),
      email: z.string().nullable(),
      username: z.string().nullable(),
      firstName: z.string().nullable(),
      lastName: z.string().nullable()
    }),
    z.object({
      type: z.literal("identity"),
      id: z.string(),
      name: z.string()
    })
  ])
  .nullable();

// An org admin's view of the org's deleted projects. Mounted at /api/v1/projects, beside the legacy router that still
// serves restore and permanent delete: both hold the cross-pod delete lock and change other domains' rows.
export const registerDeletedProjectRouter = async (
  server: FastifyZodProvider,
  { projectLifecycleService }: TProjectsRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/deleted",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listDeletedProjects",
      tags: [ApiDocsTags.Projects],
      description: "List soft-deleted projects that can still be restored",
      security: [
        {
          bearerAuth: []
        }
      ],
      querystring: z.object({
        type: z.nativeEnum(ProjectType).optional().describe(PROJECTS.LIST_DELETED.type)
      }),
      response: {
        200: z.object({
          projects: z
            .object({
              id: z.string(),
              name: z.string(),
              type: z.string(),
              deleteAfter: z.date(),
              softDeletedAt: z.date(),
              deletedBy: deletedBySchema
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projects = await projectLifecycleService.listDeletedProjects({
        actor: req.actor,
        type: req.query.type
      });
      return { projects };
    }
  });
};
