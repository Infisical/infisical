import { z } from "zod";

import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, GROUPS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedUserSchema } from "@app/server/routes/sanitizedSchemas";

import { TUserGroupMemberRouterDeps } from "./types";

const GroupUserSchema = SanitizedUserSchema.pick({
  email: true,
  username: true,
  firstName: true,
  lastName: true,
  id: true
});

// Mounted at /api/v1/groups, beside the org group router and the legacy one that still serves group deletion, the
// member and project lists, and machine identity members.
export const registerUserGroupMemberRouter = async (
  server: FastifyZodProvider,
  { userGroupMemberService, auditLogRecorderService, telemetry }: TUserGroupMemberRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/:id/users/:username",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "addUserToGroup",
      tags: [ApiDocsTags.Groups],
      params: z.object({
        id: z.string().trim().uuid().describe(GROUPS.ADD_USER.id),
        username: z.string().trim().max(255).describe(GROUPS.ADD_USER.username)
      }),
      response: {
        200: GroupUserSchema
      }
    },
    handler: async (req) => {
      const { user, group } = await userGroupMemberService.addUserToGroup({
        actor: req.actor,
        groupId: req.params.id,
        username: req.params.username
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.ADD_USER_TO_GROUP,
          metadata: {
            groupId: group.id,
            groupName: group.name,
            userId: user.id,
            username: user.username
          }
        }
      });

      telemetry.record(req, {
        event: TelemetryEventType.GroupMemberAdded,
        organizationId: req.actor.orgId,
        properties: { groupId: group.id, memberType: "user" }
      });

      return user;
    }
  });

  server.route({
    method: "DELETE",
    url: "/:id/users/:username",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "removeUserFromGroup",
      tags: [ApiDocsTags.Groups],
      params: z.object({
        id: z.string().trim().uuid().describe(GROUPS.DELETE_USER.id),
        username: z.string().trim().max(255).describe(GROUPS.DELETE_USER.username)
      }),
      response: {
        200: GroupUserSchema
      }
    },
    handler: async (req) => {
      const { user, group } = await userGroupMemberService.removeUserFromGroup({
        actor: req.actor,
        groupId: req.params.id,
        username: req.params.username
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REMOVE_USER_FROM_GROUP,
          metadata: {
            groupId: group.id,
            groupName: group.name,
            userId: user.id,
            username: user.username
          }
        }
      });

      telemetry.record(req, {
        event: TelemetryEventType.GroupMemberRemoved,
        organizationId: req.actor.orgId,
        properties: { groupId: group.id, memberType: "user" }
      });

      return user;
    }
  });
};
