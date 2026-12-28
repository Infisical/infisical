import { FastifyRequest } from "fastify";
import { z } from "zod";

import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ALERTING, ApiDocsTags } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { RateLimitError } from "@app/lib/errors";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import {
  AlertChannelType,
  AlertTelemetryAction,
  MAX_CHANNELS_PER_ALERT,
  MAX_RECIPIENTS_PER_CHANNEL
} from "../models/enums";
import { TAlertTelemetrySubject, TAlertView, TDeletedAlert } from "../services/alerts/service";
import {
  ChannelConfigSchema,
  ChannelRecipientSchema,
  CreateChannelInputSchema,
  UpdateChannelInputSchema
} from "./channel-schemas";
import { AlertResponseSchema } from "./responses";
import { TAlertingRouterDeps } from "./types";

const AUTH_MODES = [AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH];

const alertDescriptionSchema = z.string().max(1000);

const auditMetadata = (alert: TAlertView | TDeletedAlert) => ({
  alertId: alert.id,
  name: alert.name,
  resourceType: alert.resourceType,
  resourceId: alert.resourceId,
  resourceName: alert.resourceName ?? null,
  eventType: alert.eventType
});

// Mounted at /api/v1/alerts.
export const registerAlertingRouter = async (
  server: FastifyZodProvider,
  { alertService, alertChannelTestService, auditLogRecorderService, telemetry }: TAlertingRouterDeps
) => {
  const recordTelemetry = (req: FastifyRequest, action: AlertTelemetryAction, alert: TAlertTelemetrySubject) => {
    const entry = alertService.getTelemetryEvent(action, alert);
    if (!entry) return;
    telemetry.record(req, { ...entry, organizationId: req.actor.orgId });
  };

  server.route({
    method: "POST",
    url: "/",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "createAlert",
      tags: [ApiDocsTags.Alerting],
      description: "Create an alert that notifies its channels when an event happens to a resource.",
      body: z.object({
        name: z.string().min(1).max(255).describe(ALERTING.CREATE.name),
        description: alertDescriptionSchema.optional().describe(ALERTING.CREATE.description),
        resourceType: z.string().trim().min(1).max(255).describe(ALERTING.CREATE.resourceType),
        resourceId: z.string().uuid().nullable().optional().describe(ALERTING.CREATE.resourceId),
        eventType: z.string().trim().min(1).max(255).describe(ALERTING.CREATE.eventType),
        condition: z.unknown().optional().describe(ALERTING.CREATE.condition),
        enabled: z.boolean().optional().describe(ALERTING.CREATE.enabled),
        projectId: z.string().trim().min(1).max(36).nullable().optional().describe(ALERTING.CREATE.projectId),
        channels: z
          .array(CreateChannelInputSchema)
          .min(1)
          .max(MAX_CHANNELS_PER_ALERT)
          .describe(ALERTING.CREATE.channels)
      }),
      response: { 200: z.object({ alert: AlertResponseSchema }) }
    },
    onRequest: verifyAuth(AUTH_MODES),
    handler: async (req) => {
      const alert = await alertService.createAlert({ ...req.body, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        ...(alert.projectId ? { projectId: alert.projectId } : {}),
        event: { type: EventType.CREATE_ALERT, metadata: auditMetadata(alert) }
      });
      recordTelemetry(req, AlertTelemetryAction.Create, alert);

      return { alert };
    }
  });

  server.route({
    method: "POST",
    url: "/channels/test",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "testAlertChannel",
      description: "Send a test notification through a saved channel or a channel described in the request.",
      body: z.object({
        resourceType: z.string().trim().min(1).max(255).describe(ALERTING.TEST_CHANNEL.resourceType),
        resourceId: z.string().uuid().nullable().optional().describe(ALERTING.TEST_CHANNEL.resourceId),
        projectId: z.string().trim().min(1).max(36).nullable().optional().describe(ALERTING.TEST_CHANNEL.projectId),
        alertId: z.string().uuid().optional().describe(ALERTING.TEST_CHANNEL.alertId),
        channelId: z.string().uuid().optional().describe(ALERTING.TEST_CHANNEL.channelId),
        channelType: z.nativeEnum(AlertChannelType),
        config: ChannelConfigSchema.default({}),
        recipients: z.array(ChannelRecipientSchema).max(MAX_RECIPIENTS_PER_CHANNEL).optional(),
        description: alertDescriptionSchema.optional().describe(ALERTING.TEST_CHANNEL.description)
      }),
      response: {
        200: z.object({
          success: z.boolean(),
          deliveredTo: z.number().optional(),
          error: z.string().optional()
        })
      }
    },
    onRequest: verifyAuth(AUTH_MODES),
    handler: async (req) => {
      const { projectId, resourceName, channelName, rateLimited, ...result } =
        await alertChannelTestService.testChannel({
          ...req.body,
          actor: req.actor
        });
      if (rateLimited) {
        throw new RateLimitError({
          message: `You already sent a ${req.body.channelType} test in the last minute. Try again in ${rateLimited.retryAfterSeconds}s.`
        });
      }

      await auditLogRecorderService.record(req.actor, {
        ...(projectId ? { projectId } : {}),
        event: {
          type: EventType.TEST_ALERT_CHANNEL,
          metadata: {
            channelId: req.body.channelId,
            channelName,
            channelType: req.body.channelType,
            resourceType: req.body.resourceType,
            resourceId: req.body.resourceId,
            resourceName,
            success: result.success,
            deliveredTo: result.deliveredTo,
            error: result.error
          }
        }
      });

      return result;
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "listAlerts",
      tags: [ApiDocsTags.Alerting],
      description: "List the alerts on a resource type.",
      querystring: z.object({
        resourceType: z.string().trim().min(1).max(255).describe(ALERTING.LIST.resourceType),
        resourceId: z.string().uuid().optional().describe(ALERTING.LIST.resourceId),
        projectId: z.string().trim().min(1).max(36).optional().describe(ALERTING.LIST.projectId),
        enabled: z
          .enum(["true", "false"])
          .transform((value) => value === "true")
          .optional()
          .describe(ALERTING.LIST.enabled)
      }),
      response: { 200: z.object({ alerts: AlertResponseSchema.array() }) }
    },
    onRequest: verifyAuth(AUTH_MODES),
    handler: async (req) => {
      const alerts = await alertService.listAlerts({ ...req.query, actor: req.actor });
      return { alerts };
    }
  });

  server.route({
    method: "GET",
    url: "/:alertId",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getAlertById",
      tags: [ApiDocsTags.Alerting],
      description: "Get an alert by ID.",
      params: z.object({ alertId: z.string().uuid().describe(ALERTING.GET.alertId) }),
      response: { 200: z.object({ alert: AlertResponseSchema }) }
    },
    onRequest: verifyAuth(AUTH_MODES),
    handler: async (req) => {
      const alert = await alertService.getAlertById({ alertId: req.params.alertId, actor: req.actor });
      return { alert };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:alertId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "updateAlert",
      tags: [ApiDocsTags.Alerting],
      description: "Update an alert.",
      params: z.object({ alertId: z.string().uuid().describe(ALERTING.UPDATE.alertId) }),
      body: z.object({
        name: z.string().min(1).max(255).optional().describe(ALERTING.UPDATE.name),
        description: alertDescriptionSchema.nullable().optional().describe(ALERTING.UPDATE.description),
        condition: z.unknown().optional().describe(ALERTING.UPDATE.condition),
        enabled: z.boolean().optional().describe(ALERTING.UPDATE.enabled),
        channels: z
          .array(UpdateChannelInputSchema)
          .min(1)
          .max(MAX_CHANNELS_PER_ALERT)
          .optional()
          .describe(ALERTING.UPDATE.channels)
      }),
      response: { 200: z.object({ alert: AlertResponseSchema }) }
    },
    onRequest: verifyAuth(AUTH_MODES),
    handler: async (req) => {
      const alert = await alertService.updateAlert({ alertId: req.params.alertId, ...req.body, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        ...(alert.projectId ? { projectId: alert.projectId } : {}),
        event: { type: EventType.UPDATE_ALERT, metadata: auditMetadata(alert) }
      });
      recordTelemetry(req, AlertTelemetryAction.Update, alert);

      return { alert };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:alertId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "deleteAlert",
      tags: [ApiDocsTags.Alerting],
      description: "Delete an alert and its channels.",
      params: z.object({ alertId: z.string().uuid().describe(ALERTING.DELETE.alertId) }),
      response: { 200: z.object({ alert: z.object({ id: z.string().uuid() }) }) }
    },
    onRequest: verifyAuth(AUTH_MODES),
    handler: async (req) => {
      const alert = await alertService.deleteAlert({ alertId: req.params.alertId, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        ...(alert.projectId ? { projectId: alert.projectId } : {}),
        event: { type: EventType.DELETE_ALERT, metadata: auditMetadata(alert) }
      });
      recordTelemetry(req, AlertTelemetryAction.Delete, alert);

      return { alert };
    }
  });
};

// Alerting's answer to "how many alerts post through this Slack integration", kept at the URL the delete dialog and
// API clients already call. Mounted at /api/v1/workflow-integrations/slack beside the Workflow Integrations routes.
export const registerAlertSlackIntegrationRouter = async (
  server: FastifyZodProvider,
  { alertService }: Pick<TAlertingRouterDeps, "alertService">
) => {
  server.route({
    method: "GET",
    url: "/:id/alert-count",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getSlackIntegrationAlertCount",
      security: [{ bearerAuth: [] }],
      params: z.object({ id: z.string().uuid() }),
      response: { 200: z.object({ alertCount: z.number() }) }
    },
    onRequest: verifyAuth(AUTH_MODES),
    handler: async (req) => {
      const alertCount = await alertService.countAlertsUsingSlackIntegration({ actor: req.actor, id: req.params.id });
      return { alertCount };
    }
  });
};
