import { z } from "zod";

import { RemindersSchema } from "@app/db/schemas/reminders";
import {
  MAX_CHANNELS_PER_ALERT,
  MAX_RECIPIENTS_PER_CHANNEL,
  UpdateChannelInputSchema
} from "@app/domains/platform/alerting/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

const ReminderBodySchema = z.object({
  message: z.string().trim().max(1024).optional(),
  repeatDays: z.number().min(1).nullable().optional(),
  nextReminderDate: z.string().datetime().nullable().optional(),
  fromDate: z.string().datetime().nullable().optional(),
  recipients: z
    .string()
    .uuid()
    .array()
    .max(MAX_RECIPIENTS_PER_CHANNEL * MAX_CHANNELS_PER_ALERT)
    .optional(),
  // The reminder alert's complete channel list, saved with the schedule. Replaces `recipients`.
  channels: z.array(UpdateChannelInputSchema).min(1).max(MAX_CHANNELS_PER_ALERT).optional()
});

const hasSchedule = (data: { repeatDays?: number | null; nextReminderDate?: string | null }) =>
  Boolean(data.repeatDays || data.nextReminderDate);
const SCHEDULE_REQUIRED = "At least one of repeatDays or nextReminderDate is required";

export const registerSecretReminderRouter = async (server: FastifyZodProvider) => {
  server.route({
    url: "/:secretId",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createSecretReminder",
      params: z.object({
        secretId: z.string().uuid()
      }),
      body: ReminderBodySchema.refine(hasSchedule, SCHEDULE_REQUIRED),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      await server.services.reminder.createReminder({
        actor: req.actor,
        reminder: {
          secretId: req.params.secretId,
          message: req.body.message,
          repeatDays: req.body.repeatDays,
          nextReminderDate: req.body.nextReminderDate,
          fromDate: req.body.fromDate,
          recipients: req.body.recipients,
          channels: req.body.channels
        }
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.CREATE_SECRET_REMINDER,
          metadata: {
            secretId: req.params.secretId,
            message: req.body.message,
            repeatDays: req.body.repeatDays,
            nextReminderDate: req.body.nextReminderDate,
            recipients: req.body.recipients
          }
        }
      });

      await server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.SecretReminderCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          secretId: req.params.secretId,
          reminderRepeatDays: req.body.repeatDays,
          hasNote: !!req.body.message,
          isOneTime: !req.body.repeatDays
        }
      });

      return { message: "Successfully created reminder" };
    }
  });

  // Create-only, beside the upsert at POST /:secretId: a server without this route answers 404 instead of
  // replacing a reminder the secret already has.
  server.route({
    url: "/",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createSecretReminderIfAbsent",
      description:
        "Create a reminder for a secret that has none. Returns 409 and changes nothing if it already has one.",
      body: ReminderBodySchema.extend({
        secretId: z.string().uuid().describe("The ID of the secret to add the reminder to."),
        message: auditSafeText(z.string().trim().max(1024), { allowMultiline: true }).optional()
      }).refine(hasSchedule, SCHEDULE_REQUIRED),
      response: {
        201: z.object({
          reminder: RemindersSchema.pick({
            id: true,
            secretId: true,
            message: true,
            repeatDays: true,
            nextReminderDate: true,
            fromDate: true,
            createdAt: true,
            updatedAt: true
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req, res) => {
      const { reminder, secretName } = await server.services.reminder.createReminderIfAbsent({
        actor: req.actor,
        reminder: {
          secretId: req.body.secretId,
          message: req.body.message,
          repeatDays: req.body.repeatDays,
          nextReminderDate: req.body.nextReminderDate,
          fromDate: req.body.fromDate,
          recipients: req.body.recipients,
          channels: req.body.channels
        }
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.CREATE_SECRET_REMINDER,
          metadata: {
            secretId: req.body.secretId,
            secretName,
            message: req.body.message,
            repeatDays: req.body.repeatDays,
            nextReminderDate: req.body.nextReminderDate,
            recipients: req.body.recipients
          }
        }
      });

      await server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.SecretReminderCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          secretId: req.body.secretId,
          reminderRepeatDays: req.body.repeatDays,
          hasNote: !!req.body.message,
          isOneTime: !req.body.repeatDays
        }
      });

      return res.status(201).send({ reminder });
    }
  });

  server.route({
    url: "/:secretId",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getSecretReminder",
      params: z.object({
        secretId: z.string().uuid()
      }),
      response: {
        200: z.object({
          reminder: RemindersSchema.extend({
            recipients: z.string().array().optional()
          })
            .optional()
            .nullable()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const reminder = await server.services.reminder.getReminder({
        actor: req.actor,
        secretId: req.params.secretId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.GET_SECRET_REMINDER,
          metadata: {
            secretId: req.params.secretId
          }
        }
      });
      return { reminder };
    }
  });

  server.route({
    url: "/:secretId",
    method: "DELETE",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteSecretReminder",
      params: z.object({
        secretId: z.string().uuid()
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      await server.services.reminder.deleteReminder({
        actor: req.actor,
        secretId: req.params.secretId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.DELETE_SECRET_REMINDER,
          metadata: {
            secretId: req.params.secretId
          }
        }
      });
      return { message: "Successfully deleted reminder" };
    }
  });
};
