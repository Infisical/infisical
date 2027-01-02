import { z } from "zod";

import { OrgMembershipRole, OrgRolesSchema } from "@app/db/schemas";
import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { OrgPermissionSchema } from "@app/domains/platform/organizations/ce/module";
import { ApiDocsTags, ORG_ROLE } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedOrgRoleSchema } from "@app/server/routes/sanitizedSchemas";

import { TOrgRoleRouterDeps } from "./types";

// Mounted at /api/v1/organization.
export const registerOrgRoleRouter = async (
  server: FastifyZodProvider,
  { orgRoleService, auditLogRecorderService, telemetry }: TOrgRoleRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/roles",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createOrganizationRole",
      hide: false,
      tags: [ApiDocsTags.OrganizationRoles],
      description: "Create an organization role",
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z.object({
        slug: slugSchema({ min: 1, max: 64 })
          .refine(
            (val) => !Object.values(OrgMembershipRole).includes(val as OrgMembershipRole),
            "Please choose a different slug, the slug you have entered is reserved"
          )
          .describe(ORG_ROLE.CREATE.slug),
        name: z.string().min(1).trim().max(255).describe(ORG_ROLE.CREATE.name),
        description: z.string().trim().max(255).nullish().describe(ORG_ROLE.CREATE.description),
        permissions: OrgPermissionSchema.array().max(500).describe(ORG_ROLE.CREATE.permissions)
      }),
      response: {
        200: z.object({
          role: SanitizedOrgRoleSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const role = await orgRoleService.createRole({
        actor: req.actor,
        slug: req.body.slug,
        name: req.body.name,
        description: req.body.description,
        rules: req.body.permissions
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_ORG_ROLE,
          metadata: {
            roleId: role.id,
            slug: req.body.slug,
            name: req.body.name,
            description: req.body.description,
            permissions: JSON.stringify(req.body.permissions)
          }
        }
      });

      telemetry.record(req, {
        event: TelemetryEventType.CustomRoleCreated,
        organizationId: req.actor.orgId,
        properties: {
          roleId: role.id,
          name: req.body.name,
          slug: req.body.slug,
          scope: "organization"
        }
      });

      return { role };
    }
  });

  server.route({
    method: "GET",
    url: "/roles/:roleId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getOrganizationRoleById",
      hide: false,
      tags: [ApiDocsTags.OrganizationRoles],
      description: "Get an organization role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        roleId: z.string().trim().describe(ORG_ROLE.GET.roleId)
      }),
      response: {
        200: z.object({
          role: SanitizedOrgRoleSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const role = await orgRoleService.getRoleById({ actor: req.actor, roleId: req.params.roleId });
      return { role };
    }
  });

  server.route({
    method: "PATCH",
    url: "/roles/:roleId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateOrganizationRole",
      hide: false,
      tags: [ApiDocsTags.OrganizationRoles],
      description: "Update an organization role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        roleId: z.string().trim().describe(ORG_ROLE.UPDATE.roleId)
      }),
      body: z.object({
        slug: slugSchema({ min: 1, max: 64 })
          .refine(
            (val) => !Object.values(OrgMembershipRole).includes(val as OrgMembershipRole),
            "Please choose a different slug, the slug you have entered is reserved"
          )
          .optional()
          .describe(ORG_ROLE.UPDATE.slug),
        name: z.string().trim().max(255).optional().describe(ORG_ROLE.UPDATE.name),
        description: z.string().trim().max(255).nullish().describe(ORG_ROLE.UPDATE.description),
        permissions: OrgPermissionSchema.array().max(500).optional().describe(ORG_ROLE.UPDATE.permissions)
      }),
      response: {
        200: z.object({
          role: SanitizedOrgRoleSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const role = await orgRoleService.updateRole({
        actor: req.actor,
        roleId: req.params.roleId,
        changes: {
          slug: req.body.slug,
          name: req.body.name,
          description: req.body.description,
          rules: req.body.permissions
        }
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_ORG_ROLE,
          metadata: {
            roleId: role.id,
            slug: req.body.slug,
            name: req.body.name,
            description: req.body.description,
            permissions: req.body.permissions ? JSON.stringify(req.body.permissions) : undefined
          }
        }
      });

      telemetry.record(req, {
        event: TelemetryEventType.CustomRoleUpdated,
        organizationId: req.actor.orgId,
        properties: {
          roleId: role.id,
          name: req.body.name,
          slug: req.body.slug,
          scope: "organization",
          permissionsUpdated: !!req.body.permissions
        }
      });

      return { role };
    }
  });

  server.route({
    method: "DELETE",
    url: "/roles/:roleId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteOrganizationRole",
      hide: false,
      tags: [ApiDocsTags.OrganizationRoles],
      description: "Delete an organization role",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        roleId: z.string().trim().describe(ORG_ROLE.DELETE.roleId)
      }),
      response: {
        200: z.object({
          role: SanitizedOrgRoleSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const role = await orgRoleService.deleteRole({ actor: req.actor, roleId: req.params.roleId });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.DELETE_ORG_ROLE, metadata: { roleId: role.id, slug: role.slug, name: role.name } }
      });

      telemetry.record(req, {
        event: TelemetryEventType.CustomRoleDeleted,
        organizationId: req.actor.orgId,
        properties: {
          roleId: role.id,
          name: role.name,
          slug: role.slug,
          scope: "organization"
        }
      });

      return { role };
    }
  });

  server.route({
    method: "GET",
    url: "/roles",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOrganizationRoles",
      hide: false,
      tags: [ApiDocsTags.OrganizationRoles],
      description: "List organization roles",
      security: [
        {
          bearerAuth: []
        }
      ],
      response: {
        200: z.object({
          roles: OrgRolesSchema.omit({ permissions: true }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const roles = await orgRoleService.listRoles({ actor: req.actor });
      return { roles };
    }
  });

  server.route({
    method: "GET",
    url: "/roles/slug/:roleSlug",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getOrganizationRoleBySlug",
      hide: false,
      tags: [ApiDocsTags.OrganizationRoles],
      description: "Get an organization role by slug",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        roleSlug: z.string().trim().describe(ORG_ROLE.GET_ROLE_BY_SLUG.roleSlug)
      }),
      response: {
        200: z.object({
          role: SanitizedOrgRoleSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const role = await orgRoleService.getRoleBySlug({ actor: req.actor, slug: req.params.roleSlug });
      return { role };
    }
  });

  server.route({
    method: "GET",
    url: "/permissions",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getOrganizationPermissions",
      response: {
        200: z.object({
          memberships: z
            .object({
              id: z.string(),
              roles: z
                .object({
                  role: z.string()
                })
                .array()
            })
            .array(),
          permissions: z.any().array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { permissions, memberships } = await orgRoleService.getPermissions({ actor: req.actor });
      return { permissions, memberships };
    }
  });
};
