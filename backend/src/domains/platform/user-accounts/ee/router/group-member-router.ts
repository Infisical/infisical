import { z } from "zod";

import { PostHogEventTypes, TTelemetryRecorder } from "@app/domains/lib/telemetry";
import { EventType, type TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, GROUPS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedUserSchema } from "@app/server/routes/sanitizedSchemas";

import { TUserGroupMembershipService } from "../services/user-group-memberships/service";

export type TUserGroupMemberRouterDeps = {
  userGroupMembershipService: TUserGroupMembershipService;
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};

const GroupUserSchema = SanitizedUserSchema.pick({
  email: true,
  username: true,
  firstName: true,
  lastName: true,
  id: true
});

// Mounted at /api/v1/groups, beside the Organizations group router and the legacy one that still serves group
// deletion, the member lists and machine identity members.
export const registerUserGroupMemberRouter = async (
  server: FastifyZodProvider,
  { userGroupMembershipService, auditLogRecorderService, telemetry }: TUserGroupMemberRouterDeps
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
        username: z.string().trim().describe(GROUPS.ADD_USER.username)
      }),
      response: {
        200: GroupUserSchema
      }
    },
    handler: async (req) => {
      const { user, group } = await userGroupMembershipService.addUserToGroup({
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
        event: PostHogEventTypes.GroupMemberAdded,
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
        username: z.string().trim().describe(GROUPS.DELETE_USER.username)
      }),
      response: {
        200: GroupUserSchema
      }
    },
    handler: async (req) => {
      const { user, group } = await userGroupMembershipService.removeUserFromGroup({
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
        event: PostHogEventTypes.GroupMemberRemoved,
        organizationId: req.actor.orgId,
        properties: { groupId: group.id, memberType: "user" }
      });

      return user;
    }
  });
};
