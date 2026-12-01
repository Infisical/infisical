import { z } from "zod";

import { ProjectRolesSchema, ProjectType, SortDirection } from "@app/db/schemas";
import { ApiDocsTags, PROJECTS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { CharacterType, characterValidator } from "@app/lib/validator/validate-string";
import { readLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedProjectSchema } from "@app/server/routes/sanitizedSchemas";
import { SearchProjectSortBy } from "@app/services/project/project-types";

import { TProjectReadsService } from "../services/project-reads/service";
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

export const projectWithEnv = SanitizedProjectSchema.merge(
  z.object({
    _id: z.string(),
    environments: z.object({ name: z.string(), slug: z.string(), id: z.string() }).array(),
    deletedEnvironments: z
      .object({
        id: z.string(),
        name: z.string(),
        slug: z.string(),
        deleteAfter: z.date(),
        softDeletedAt: z.date(),
        deletedBy: deletedBySchema
      })
      .array()
  })
);

export type TProjectRouterDeps = Pick<TProjectsRouterDeps, "projectLifecycleService"> & {
  projectReadsService: TProjectReadsService;
};

// The project listings, project reads and the org's deleted projects. Mounted at /api/v1/projects beside the legacy
// router, which still serves create, update, delete, restore and permanent delete: those hold the cross-pod delete
// lock and change other domains' rows.
export const registerProjectRouter = async (
  server: FastifyZodProvider,
  { projectReadsService, projectLifecycleService }: TProjectRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/accessible-with-sub-orgs",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "listAccessibleProjectsWithSubOrgs",
      response: {
        200: z.object({
          projects: SanitizedProjectSchema.pick({ id: true, orgId: true, name: true, slug: true, type: true }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const projects = await projectReadsService.listAccessibleWithSubOrgs({
        userId: req.actor.id,
        orgId: req.actor.orgId
      });
      return { projects };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listProjects",
      tags: [ApiDocsTags.Projects],
      description: "List projects",
      security: [
        {
          bearerAuth: []
        }
      ],
      querystring: z.object({
        includeRoles: z
          .enum(["true", "false"])
          .default("false")
          .transform((value) => value === "true")
          .describe(PROJECTS.LIST.includeRoles),
        type: z.nativeEnum(ProjectType).optional().describe(PROJECTS.LIST.type),
        limit: z.coerce.number().int().min(1).max(100).optional().describe(PROJECTS.LIST.limit),
        offset: z.coerce.number().int().min(0).default(0).describe(PROJECTS.LIST.offset)
      }),
      response: {
        200: z.object({
          projects: projectWithEnv
            .extend({
              roles: ProjectRolesSchema.array().optional()
            })
            .array(),
          totalCount: z.number().describe(PROJECTS.LIST.totalCount)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.API_KEY, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { projects, totalCount } = await projectReadsService.listProjects({
        includeRoles: req.query.includeRoles,
        actor: req.actor,
        type: req.query.type,
        limit: req.query.limit,
        offset: req.query.offset
      });
      return { projects, totalCount };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getProjectById",
      tags: [ApiDocsTags.Projects],
      description: "Get project",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectId: z.string().trim().describe(PROJECTS.GET.projectId)
      }),
      response: {
        200: z.object({
          project: projectWithEnv.optional()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.SERVICE_TOKEN, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const project = await projectReadsService.getProject({
        filter: { projectId: req.params.projectId },
        actor: req.actor
      });
      return { project };
    }
  });

  server.route({
    method: "GET",
    url: "/slug/:slug",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getProjectBySlug",
      tags: [ApiDocsTags.Projects],
      description: "Get project details by slug",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        slug: slugSchema({ max: 64 }).describe("The slug of the project to get.")
      }),
      response: {
        200: projectWithEnv
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const project = await projectReadsService.getProject({
        filter: { orgId: req.actor.orgId, slug: req.params.slug },
        actor: req.actor
      });

      return project;
    }
  });

  server.route({
    method: "POST",
    url: "/search",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "searchProjects",
      body: z.object({
        limit: z.number().default(100),
        offset: z.number().default(0),
        type: z.nativeEnum(ProjectType).optional(),
        orderBy: z.nativeEnum(SearchProjectSortBy).optional().default(SearchProjectSortBy.NAME),
        orderDirection: z.nativeEnum(SortDirection).optional().default(SortDirection.ASC),
        projectIds: z.string().trim().array().optional(),
        name: z
          .string()
          .trim()
          .refine(
            (val) => characterValidator([CharacterType.AlphaNumeric, CharacterType.Spaces, CharacterType.Hyphen])(val),
            {
              message: "Invalid pattern: only alphanumeric characters, spaces, - are allowed."
            }
          )
          .optional()
      }),
      response: {
        200: z.object({
          projects: SanitizedProjectSchema.extend({ isMember: z.boolean(), isDirectMember: z.boolean() }).array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { projects, totalCount } = await projectReadsService.searchProjects({
        actor: req.actor,
        ...req.body
      });

      return { projects, totalCount };
    }
  });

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
