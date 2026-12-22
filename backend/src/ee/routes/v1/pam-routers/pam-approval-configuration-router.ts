import z from "zod";

import { SlackDirectMessageReadiness } from "@app/domains/platform/workflow-integrations/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { PamNotificationEvent } from "@app/ee/services/pam/pam-enums";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { ApproverType } from "@app/services/approval-policy/approval-policy-enums";
import {
  AutoApprovalConfigResponseSchema,
  AutoApprovalConfigSchema
} from "@app/services/approval-policy/auto-approval/auto-approval-schemas";

const ApproverSchema = z.object({
  type: z.nativeEnum(ApproverType),
  id: z.string().uuid()
});

const StepSchema = z.object({
  approvers: z.array(ApproverSchema).max(100)
});

const NotificationChannelSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(256)
});

const NotificationConfigSchema = z.object({
  workflowIntegrationId: z.string().uuid(),
  channels: z.array(NotificationChannelSchema).min(1).max(20),
  events: z.array(z.nativeEnum(PamNotificationEvent)).min(1)
});

// Responses describe stored data rather than constrain it, so a row whose jsonb fails parsing
// (returned as an empty array) can't fail serialization and break the whole GET
const NotificationConfigResponseSchema = z.object({
  id: z.string().uuid(),
  workflowIntegrationId: z.string().uuid(),
  integration: z.string(),
  integrationSlug: z.string(),
  channels: z.object({ id: z.string(), name: z.string() }).array(),
  events: z.nativeEnum(PamNotificationEvent).array()
});

const SlackApproversSchema = z.object({
  workflowIntegrationId: z
    .string()
    .uuid()
    .nullable()
    .describe("The Slack integration that DMs approvers about new requests. Null turns Slack DMs off."),
  allowDecisions: z
    .boolean()
    .describe("Whether approvers can approve or deny from the DM. Off, the DM only links to the request in Infisical.")
});

const SLACK_MATCH_APPROVER_SEPARATOR = ":";

export const registerPamApprovalConfigurationRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/:folderId/approval-configuration",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getPamFolderApprovalConfiguration",
      params: z.object({
        folderId: z.string().uuid()
      }),
      response: {
        200: z.object({
          steps: z.array(
            z.object({
              approvers: z.array(ApproverSchema)
            })
          ),
          notificationConfigs: z.array(NotificationConfigResponseSchema),
          breakGlassUsers: z.array(ApproverSchema),
          autoApproval: AutoApprovalConfigResponseSchema,
          emailApproversOnRequest: z
            .boolean()
            .describe(
              "Whether approvers are emailed when access is requested. In-app notifications, alerts, and break-glass and auto-approval emails are unaffected."
            ),
          slackApprovers: SlackApproversSchema.extend({
            integrationSlug: z.string().nullable().describe("The Slack integration's slug, for display.")
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const result = await server.services.pamAccessRequest.getApprovalConfiguration({
        folderId: req.params.folderId,
        projectId: req.internalPamProjectId,
        actor: req.actor
      });
      return result;
    }
  });

  server.route({
    method: "PUT",
    url: "/:folderId/approval-configuration",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "updatePamFolderApprovalConfiguration",
      params: z.object({
        folderId: z.string().uuid()
      }),
      body: z.object({
        steps: z.array(StepSchema).max(1),
        notificationConfigs: z.array(NotificationConfigSchema).max(10).optional(),
        breakGlassUsers: z
          .array(ApproverSchema)
          .max(20)
          .optional()
          .describe(
            "Users and groups allowed to grant themselves access without an approver. Omitted leaves the stored list unchanged; an empty array clears it."
          ),
        autoApproval: AutoApprovalConfigSchema.optional(),
        emailApproversOnRequest: z
          .boolean()
          .optional()
          .describe(
            "Whether approvers are emailed when access is requested. In-app notifications, alerts, and break-glass and auto-approval emails are unaffected. Omitted leaves the stored value unchanged."
          ),
        slackApprovers: SlackApproversSchema.optional().describe(
          "Slack DMs to approvers about new requests. Omitted leaves the stored settings unchanged."
        )
      }),
      response: {
        200: z.object({
          policyId: z.string().uuid().nullable()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const result = await server.services.pamAccessRequest.setApprovalConfiguration({
        folderId: req.params.folderId,
        projectId: req.internalPamProjectId,
        steps: req.body.steps,
        notificationConfigs: req.body.notificationConfigs,
        breakGlassUsers: req.body.breakGlassUsers,
        autoApproval: req.body.autoApproval,
        emailApproversOnRequest: req.body.emailApproversOnRequest,
        slackApprovers: req.body.slackApprovers,
        actor: req.actor
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: req.internalPamProjectId,
        event: {
          type: EventType.PAM_APPROVAL_CONFIG_UPDATE,
          metadata: {
            folderId: req.params.folderId,
            policyId: result.policyId,
            stepCount: result.stepCount,
            notificationConfigCount: result.notificationConfigCount,
            breakGlassUserCount: result.breakGlassUserCount,
            autoApprovalRuleCount: result.autoApprovalRuleCount,
            emailApproversOnRequest: result.emailApproversOnRequest,
            slackApproversWorkflowIntegrationId: result.slackApprovers?.workflowIntegrationId,
            slackApproversIntegrationSlug: result.slackApprovers ? result.slackApproversIntegrationSlug : undefined,
            slackApproversAllowDecisions: result.slackApprovers?.allowDecisions
          }
        }
      });

      return { policyId: result.policyId };
    }
  });

  server.route({
    method: "GET",
    url: "/:folderId/approval-configuration/slack-matches",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getPamFolderSlackApproverMatches",
      description: "Look up which of a folder's approvers have a Slack account in a Slack integration's workspace",
      params: z.object({
        folderId: z.string().uuid().describe("The PAM folder whose approvers are looked up.")
      }),
      querystring: z.object({
        workflowIntegrationId: z.string().uuid().describe("The Slack integration whose workspace is searched."),
        approvers: z
          .string()
          .max(4096)
          .transform((value, ctx) => {
            const approvers = value
              .split(",")
              .filter(Boolean)
              .map((entry) => {
                const [type, id] = entry.split(SLACK_MATCH_APPROVER_SEPARATOR);
                return ApproverSchema.safeParse({ type, id });
              });
            if (approvers.length > 50 || approvers.some((approver) => !approver.success)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Pass up to 50 approvers as a comma-separated list of type:id, such as user:<id>,group:<id>"
              });
              return z.NEVER;
            }
            return approvers.map((approver) => approver.data!);
          })
          .describe("The approvers to look up, as a comma-separated list of type:id.")
      }),
      response: {
        200: z.object({
          readiness: z
            .nativeEnum(SlackDirectMessageReadiness)
            .describe(
              "ready: the integration can DM approvers. needs-reconnect: reconnect it to grant the DM permissions. instance-not-configured: an instance admin has to set up the Slack app for DMs first."
            ),
          approvers: z.array(
            ApproverSchema.extend({
              matched: z.number().describe("Users behind this approver who have a Slack account with the same email."),
              total: z.number().describe("Users behind this approver: 1 for a user, the member count for a group."),
              checked: z
                .boolean()
                .describe("False when Slack was not asked about every user, so matched is a lower bound.")
            })
          )
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) =>
      server.services.pamAccessRequest.getSlackApproverMatches({
        folderId: req.params.folderId,
        projectId: req.internalPamProjectId,
        workflowIntegrationId: req.query.workflowIntegrationId,
        approvers: req.query.approvers,
        actor: req.actor
      })
  });
};
