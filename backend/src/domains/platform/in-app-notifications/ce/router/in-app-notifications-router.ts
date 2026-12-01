import { FastifyRequest } from "fastify";
import { z } from "zod";

import { UserNotificationsSchema } from "@app/db/schemas/user-notifications";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { TInAppNotificationInboxService } from "../services/in-app-notification-inbox/service";

export type TInAppNotificationsRouterServices = { inAppNotificationInboxService: TInAppNotificationInboxService };

// verifyAuth already limits these routes to user sessions; this narrows the type.
const inboxOwner = (req: FastifyRequest) => {
  if (req.auth.authMode !== AuthMode.JWT) {
    throw new PermissionDeniedError({ message: "This endpoint can only be accessed by users" });
  }
  return { userId: req.auth.userId, orgId: req.auth.orgId };
};

export const registerInAppNotificationsRouter = async (
  server: FastifyZodProvider,
  services: TInAppNotificationsRouterServices
) => {
  server.route({
    url: "/user",
    config: {
      rateLimit: readLimit
    },
    method: "GET",
    schema: {
      operationId: "listUserNotifications",
      response: {
        200: z.object({
          notifications: UserNotificationsSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const notifications = await services.inAppNotificationInboxService.listNotifications(inboxOwner(req));

      return { notifications: notifications.map((notification) => notification.toJSON()) };
    }
  });

  server.route({
    url: "/user",
    config: {
      rateLimit: writeLimit
    },
    method: "DELETE",
    schema: {
      operationId: "deleteUserNotifications",
      response: {
        204: z.string().length(0)
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req, reply) => {
      await services.inAppNotificationInboxService.deleteReadNotifications(inboxOwner(req));

      return reply.code(204).send("");
    }
  });

  server.route({
    url: "/user/:notificationId",
    config: {
      rateLimit: writeLimit
    },
    method: "DELETE",
    schema: {
      operationId: "deleteUserNotification",
      params: z.object({
        notificationId: z.string()
      }),
      response: {
        200: z.object({
          notification: UserNotificationsSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const notification = await services.inAppNotificationInboxService.deleteNotification({
        notificationId: req.params.notificationId,
        userId: inboxOwner(req).userId
      });

      return { notification: notification.toJSON() };
    }
  });

  server.route({
    url: "/user/:notificationId",
    config: {
      rateLimit: writeLimit
    },
    method: "PATCH",
    schema: {
      operationId: "updateUserNotification",
      params: z.object({
        notificationId: z.string()
      }),
      body: z.object({
        isRead: z.boolean()
      }),
      response: {
        200: z.object({
          notification: UserNotificationsSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const notification = await services.inAppNotificationInboxService.changeReadState({
        notificationId: req.params.notificationId,
        userId: inboxOwner(req).userId,
        isRead: req.body.isRead
      });

      await server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.NotificationUpdated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          notificationId: req.params.notificationId,
          ...req.body
        }
      });

      return { notification: notification.toJSON() };
    }
  });

  server.route({
    url: "/user/mark-as-read",
    config: {
      rateLimit: writeLimit
    },
    method: "POST",
    schema: {
      operationId: "markUserNotificationsAsRead"
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      await services.inAppNotificationInboxService.markAllAsRead(inboxOwner(req));
    }
  });
};
