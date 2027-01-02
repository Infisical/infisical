import { packRules } from "@casl/ability/extra";
import { z } from "zod";

import { ProjectMembershipRole, ProjectRolesSchema } from "@app/db/schemas";
import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import {
  backfillPermissionV1SchemaToV2Schema,
  ProjectPermissionV1Schema
} from "@app/domains/platform/projects/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { PROJECT_ROLE } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedRoleSchemaV1 } from "@app/server/routes/sanitizedSchemas";

import { TProjectRoleRouterDeps } from "./project-role-router";

export const registerDeprecatedProjectRoleRouter = async (
  server: FastifyZodProvider,
  {
    projectRoleService,
    projectsService,
    auditLogRecorderService,
    telemetry
  }: TProjectRoleRouterDeps & { projectsService: TProjectsService }
) => {
  server.route({
    method: "POST",
    url: "/:projectSlug/roles",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      description: "Create a project role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectSlug: z.string().trim().describe(PROJECT_ROLE.CREATE.projectSlug)
      }),
      body: z.object({
        slug: slugSchema({ max: 64 })
          .refine(
            (val) => !Object.values(ProjectMembershipRole).includes(val as ProjectMembershipRole),
            "Please choose a different slug, the slug you have entered is reserved"
          )
          .describe(PROJECT_ROLE.CREATE.slug),
        name: z.string().min(1).trim().max(255).describe(PROJECT_ROLE.CREATE.name),
        description: z.string().trim().max(255).nullish().describe(PROJECT_ROLE.CREATE.description),
        permissions: ProjectPermissionV1Schema.array().max(500).describe(PROJECT_ROLE.CREATE.permissions)
      }),
      response: {
        200: z.object({
          role: SanitizedRoleSchemaV1
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const rules = backfillPermissionV1SchemaToV2Schema(req.body.permissions, true);
      const stringifiedPermissions = JSON.stringify(packRules(rules));

      const { id: projectId } = await projectsService.getProjectBySlug({
        orgId: req.actor.orgId,
        slug: req.params.projectSlug
      });
      const role = await projectRoleService.createRole({
        actor: req.actor,
        projectId,
        slug: req.body.slug,
        name: req.body.name,
        description: req.body.description,
        rules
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
        projectId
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
    url: "/:projectSlug/roles/:roleId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      description: "Update a project role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectSlug: z.string().trim().describe(PROJECT_ROLE.UPDATE.projectSlug),
        roleId: z.string().trim().describe(PROJECT_ROLE.UPDATE.roleId)
      }),
      body: z.object({
        slug: slugSchema({ max: 64 })
          .refine(
            (val) => !Object.values(ProjectMembershipRole).includes(val as ProjectMembershipRole),
            "Please choose a different slug, the slug you have entered is reserved"
          )
          .describe(PROJECT_ROLE.UPDATE.slug)
          .optional(),
        name: z.string().trim().max(255).optional().describe(PROJECT_ROLE.UPDATE.name),
        description: z.string().trim().max(255).nullish().describe(PROJECT_ROLE.UPDATE.description),
        permissions: ProjectPermissionV1Schema.array().max(500).describe(PROJECT_ROLE.UPDATE.permissions).optional()
      }),
      response: {
        200: z.object({
          role: SanitizedRoleSchemaV1
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const rules = req.body.permissions ? backfillPermissionV1SchemaToV2Schema(req.body.permissions, true) : undefined;
      const stringifiedPermissions = rules ? JSON.stringify(packRules(rules)) : undefined;

      const { id: projectId } = await projectsService.getProjectBySlug({
        orgId: req.actor.orgId,
        slug: req.params.projectSlug
      });

      const role = await projectRoleService.updateRole({
        actor: req.actor,
        projectId,
        roleId: req.params.roleId,
        changes: {
          slug: req.body.slug,
          name: req.body.name,
          description: req.body.description,
          rules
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
    url: "/:projectSlug/roles/:roleId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      description: "Delete a project role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectSlug: z.string().trim().describe(PROJECT_ROLE.DELETE.projectSlug),
        roleId: z.string().trim().describe(PROJECT_ROLE.DELETE.roleId)
      }),
      response: {
        200: z.object({
          role: SanitizedRoleSchemaV1
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { id: projectId } = await projectsService.getProjectBySlug({
        orgId: req.actor.orgId,
        slug: req.params.projectSlug
      });

      const role = await projectRoleService.deleteRole({
        actor: req.actor,
        projectId,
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
    url: "/:projectSlug/roles",
    config: {
      rateLimit: readLimit
    },
    schema: {
      description: "List project role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectSlug: z.string().trim().describe(PROJECT_ROLE.LIST.projectSlug)
      }),
      response: {
        200: z.object({
          roles: ProjectRolesSchema.omit({ permissions: true, version: true }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { id: projectId } = await projectsService.getProjectBySlug({
        orgId: req.actor.orgId,
        slug: req.params.projectSlug
      });

      const roles = await projectRoleService.listRoles({ actor: req.actor, projectId });
      return { roles: roles.map((el) => ({ ...el, projectId: el.projectId as string })) };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectSlug/roles/slug/:slug",
    config: {
      rateLimit: readLimit
    },
    schema: {
      params: z.object({
        projectSlug: z.string().trim().describe(PROJECT_ROLE.GET_ROLE_BY_SLUG.projectSlug),
        slug: z.string().trim().describe(PROJECT_ROLE.GET_ROLE_BY_SLUG.roleSlug)
      }),
      response: {
        200: z.object({
          role: SanitizedRoleSchemaV1
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { id: projectId } = await projectsService.getProjectBySlug({
        orgId: req.actor.orgId,
        slug: req.params.projectSlug
      });

      const role = await projectRoleService.getRoleBySlug({
        actor: req.actor,
        projectId,
        slug: req.params.slug
      });

      return { role: { ...role, projectId: role.projectId as string } };
    }
  });
};
