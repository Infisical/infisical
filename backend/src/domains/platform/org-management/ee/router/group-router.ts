import { z } from "zod";

import { GroupsSchema, OrgMembershipRole } from "@app/db/schemas";
import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, GROUPS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TGroupRouterDeps } from "./types";

const GroupWithRoleSchema = GroupsSchema.extend({
  role: z.string(),
  roleId: z.string().nullish()
});

// Mounted at /api/v1/groups. Delete and members stay in the legacy router (legacy cleanup, SCIM/LDAP writers).
export const registerOrgGroupRouter = async (
  server: FastifyZodProvider,
  { orgGroupService, auditLogRecorderService, telemetry }: TGroupRouterDeps
) => {
  server.route({
    url: "/",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "createGroup",
      tags: [ApiDocsTags.Groups],
      body: z.object({
        name: z.string().trim().min(1).max(255).describe(GROUPS.CREATE.name),
        slug: slugSchema({ min: 5, max: 255 }).optional().describe(GROUPS.CREATE.slug),
        role: z.string().trim().min(1).max(255).default(OrgMembershipRole.NoAccess).describe(GROUPS.CREATE.role)
      }),
      response: {
        200: GroupsSchema
      }
    },
    handler: async (req) => {
      const group = await orgGroupService.createGroup({
        actor: req.actor,
        name: req.body.name,
        slug: req.body.slug,
        role: req.body.role
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_GROUP,
          metadata: {
            groupId: group.id,
            name: group.name,
            slug: group.slug,
            role: req.body.role
          }
        }
      });

      telemetry.record(req, {
        event: TelemetryEventType.GroupCreated,
        organizationId: req.actor.orgId,
        properties: {
          groupId: group.id,
          name: group.name
        }
      });

      return group;
    }
  });

  server.route({
    url: "/:id",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getGroupById",
      tags: [ApiDocsTags.Groups],
      params: z.object({
        id: z.string().trim().uuid().describe(GROUPS.GET_BY_ID.id)
      }),
      response: {
        200: GroupWithRoleSchema.extend({
          customRoleSlug: z.string().nullable()
        })
      }
    },
    handler: async (req) => orgGroupService.getGroup({ actor: req.actor, groupId: req.params.id })
  });

  server.route({
    url: "/",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "listGroups",
      tags: [ApiDocsTags.Groups],
      response: {
        200: GroupWithRoleSchema.array()
      }
    },
    handler: async (req) => {
      const entries = await orgGroupService.listGroups({ actor: req.actor });
      return entries.map(({ group, role, roleId }) => ({ ...group.toJSON(), role, roleId }));
    }
  });

  server.route({
    url: "/:id",
    method: "PATCH",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateGroup",
      tags: [ApiDocsTags.Groups],
      params: z.object({
        id: z.string().trim().uuid().describe(GROUPS.UPDATE.id)
      }),
      body: z
        .object({
          name: z.string().trim().min(1).max(255).describe(GROUPS.UPDATE.name),
          slug: slugSchema({ min: 5, max: 255 }).describe(GROUPS.UPDATE.slug),
          role: z.string().trim().min(1).max(255).describe(GROUPS.UPDATE.role)
        })
        .partial(),
      response: {
        200: GroupsSchema
      }
    },
    handler: async (req) => {
      const group = await orgGroupService.updateGroup({
        actor: req.actor,
        groupId: req.params.id,
        name: req.body.name,
        slug: req.body.slug,
        role: req.body.role
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_GROUP,
          metadata: {
            groupId: group.id,
            name: req.body.name,
            slug: req.body.slug,
            role: req.body.role
          }
        }
      });

      telemetry.record(req, {
        event: TelemetryEventType.GroupUpdated,
        organizationId: req.actor.orgId,
        properties: {
          groupId: group.id,
          name: group.name
        }
      });

      return group;
    }
  });
};
