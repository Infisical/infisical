import { packRules } from "@casl/ability/extra";
import { z } from "zod";

import { ProjectMembershipRole, ProjectRolesSchema } from "@app/db/schemas";
import { TelemetryEventType, TTelemetryRecorder } from "@app/domains/lib/telemetry";
import { EventType, TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import { ProjectPermissionV2Schema } from "@app/domains/platform/projects/ce/module";
import { ApiDocsTags, PROJECT_ROLE } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { checkForInvalidPermissionCombination } from "@app/server/lib/project-permission-input";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedRoleSchema } from "@app/server/routes/sanitizedSchemas";

import type { TProjectRoleService } from "../../ce/services/project-roles/service";

export type TProjectRoleRouterDeps = {
  projectRoleService: TProjectRoleService;
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};

// The deprecated v2 routes are the same handlers under another prefix: their operation ids have no suffix and they
// have no lookup by role id.
type TProjectRoleRoutes = { operationIdSuffix: "" | "V1"; hasGetById: boolean };

const registerProjectRoleRoutes = (
  server: FastifyZodProvider,
  { projectRoleService, auditLogRecorderService, telemetry }: TProjectRoleRouterDeps,
  { operationIdSuffix, hasGetById }: TProjectRoleRoutes
) => {
  server.route({
    method: "POST",
    url: "/:projectId/roles",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: `createProjectRole${operationIdSuffix}`,
      tags: [ApiDocsTags.ProjectRoles],
      description: "Create a project role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectId: z.string().trim().describe(PROJECT_ROLE.CREATE.projectId)
      }),
      body: z.object({
        slug: slugSchema({ min: 1, max: 64 })
          .refine(
            (val) => !Object.values(ProjectMembershipRole).includes(val as ProjectMembershipRole),
            "Please choose a different slug, the slug you have entered is reserved"
          )
          .describe(PROJECT_ROLE.CREATE.slug),
        name: z.string().min(1).trim().max(255).describe(PROJECT_ROLE.CREATE.name),
        description: z.string().trim().max(255).nullish().describe(PROJECT_ROLE.CREATE.description),
        permissions: ProjectPermissionV2Schema.array()
          .max(500)
          .describe(PROJECT_ROLE.CREATE.permissions)
          .refine(checkForInvalidPermissionCombination)
      }),
      response: {
        200: z.object({
          role: SanitizedRoleSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const stringifiedPermissions = JSON.stringify(packRules(req.body.permissions));

      const role = await projectRoleService.createRole({
        actor: req.actor,
        projectId: req.params.projectId,
        slug: req.body.slug,
        name: req.body.name,
        description: req.body.description,
        rules: req.body.permissions
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_PROJECT_ROLE,
          metadata: {
            roleId: role.id,
            slug: req.body.slug,
            name: req.body.name,
            description: req.body.description,
            permissions: stringifiedPermissions
          }
        },
        projectId: role.projectId as string
      });

      telemetry.record(req, {
        event: TelemetryEventType.CustomRoleCreated,
        organizationId: req.actor.orgId,
        properties: {
          roleId: role.id,
          name: req.body.name,
          slug: req.body.slug,
          scope: "project"
        }
      });

      return { role: { ...role, projectId: role.projectId as string } };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:projectId/roles/:roleId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: `updateProjectRole${operationIdSuffix}`,
      tags: [ApiDocsTags.ProjectRoles],
      description: "Update a project role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectId: z.string().trim().describe(PROJECT_ROLE.UPDATE.projectId),
        roleId: z.string().trim().describe(PROJECT_ROLE.UPDATE.roleId)
      }),
      body: z.object({
        slug: slugSchema({ min: 1, max: 64 })
          .refine(
            (val) => !Object.values(ProjectMembershipRole).includes(val as ProjectMembershipRole),
            "Please choose a different slug, the slug you have entered is reserved"
          )
          .optional()
          .describe(PROJECT_ROLE.UPDATE.slug),
        name: z.string().trim().max(255).optional().describe(PROJECT_ROLE.UPDATE.name),
        description: z.string().trim().max(255).nullish().describe(PROJECT_ROLE.UPDATE.description),
        permissions: ProjectPermissionV2Schema.array()
          .max(500)
          .describe(PROJECT_ROLE.UPDATE.permissions)
          .optional()
          .superRefine(checkForInvalidPermissionCombination)
      }),
      response: {
        200: z.object({
          role: SanitizedRoleSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const stringifiedPermissions = req.body.permissions ? JSON.stringify(packRules(req.body.permissions)) : undefined;
      const role = await projectRoleService.updateRole({
        actor: req.actor,
        projectId: req.params.projectId,
        roleId: req.params.roleId,
        changes: {
          slug: req.body.slug,
          name: req.body.name,
          description: req.body.description,
          rules: req.body.permissions ? req.body.permissions : undefined
        }
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_PROJECT_ROLE,
          metadata: {
            roleId: role.id,
            slug: role.slug,
            name: role.name,
            description: req.body.description,
            permissions: stringifiedPermissions
          }
        },
        projectId: role.projectId as string
      });

      telemetry.record(req, {
        event: TelemetryEventType.CustomRoleUpdated,
        organizationId: req.actor.orgId,
        properties: {
          roleId: role.id,
          name: req.body.name,
          slug: req.body.slug,
          scope: "project",
          permissionsUpdated: !!req.body.permissions
        }
      });

      return { role: { ...role, projectId: role.projectId as string } };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:projectId/roles/:roleId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: `deleteProjectRole${operationIdSuffix}`,
      tags: [ApiDocsTags.ProjectRoles],
      description: "Delete a project role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectId: z.string().trim().describe(PROJECT_ROLE.DELETE.projectId),
        roleId: z.string().trim().describe(PROJECT_ROLE.DELETE.roleId)
      }),
      response: {
        200: z.object({
          role: SanitizedRoleSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const role = await projectRoleService.deleteRole({
        actor: req.actor,
        projectId: req.params.projectId,
        roleId: req.params.roleId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.DELETE_PROJECT_ROLE,
          metadata: {
            roleId: role.id,
            slug: role.slug,
            name: role.name
          }
        },
        projectId: role.projectId as string
      });

      telemetry.record(req, {
        event: TelemetryEventType.CustomRoleDeleted,
        organizationId: req.actor.orgId,
        properties: {
          roleId: role.id,
          name: role.name,
          slug: role.slug,
          scope: "project"
        }
      });

      return { role: { ...role, projectId: role.projectId as string } };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/roles",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: `listProjectRoles${operationIdSuffix}`,
      tags: [ApiDocsTags.ProjectRoles],
      description: "List project role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectId: z.string().trim().describe(PROJECT_ROLE.LIST.projectId)
      }),
      response: {
        200: z.object({
          roles: ProjectRolesSchema.omit({ permissions: true, version: true }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const roles = await projectRoleService.listRoles({ actor: req.actor, projectId: req.params.projectId });
      return { roles: roles.map((el) => ({ ...el, projectId: el.projectId as string })) };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/roles/slug/:roleSlug",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: `getProjectRoleBySlug${operationIdSuffix}`,
      tags: [ApiDocsTags.ProjectRoles],
      params: z.object({
        projectId: z.string().trim().describe(PROJECT_ROLE.GET_ROLE_BY_SLUG.projectId),
        roleSlug: z.string().trim().describe(PROJECT_ROLE.GET_ROLE_BY_SLUG.roleSlug)
      }),
      response: {
        200: z.object({
          role: SanitizedRoleSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const role = await projectRoleService.getRoleBySlug({
        actor: req.actor,
        projectId: req.params.projectId,
        slug: req.params.roleSlug
      });

      return { role: { ...role, projectId: role.projectId as string } };
    }
  });

  if (!hasGetById) return;

  server.route({
    method: "GET",
    url: "/roles/:roleId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: `getProjectRoleById${operationIdSuffix}`,
      tags: [ApiDocsTags.ProjectRoles],
      description: "Get a project role by ID",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        roleId: z.string().trim().uuid().describe(PROJECT_ROLE.GET_ROLE_BY_ID.roleId)
      }),
      response: {
        200: z.object({
          role: SanitizedRoleSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const role = await projectRoleService.getRoleById({ actor: req.actor, roleId: req.params.roleId });

      return { role };
    }
  });
};

export const registerProjectRoleRouter = async (server: FastifyZodProvider, deps: TProjectRoleRouterDeps) =>
  registerProjectRoleRoutes(server, deps, { operationIdSuffix: "V1", hasGetById: true });

export const registerDeprecatedProjectRoleV2Router = async (server: FastifyZodProvider, deps: TProjectRoleRouterDeps) =>
  registerProjectRoleRoutes(server, deps, { operationIdSuffix: "", hasGetById: false });
