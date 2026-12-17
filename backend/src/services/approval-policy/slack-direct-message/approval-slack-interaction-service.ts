import { z } from "zod";

import { TBlocklistService } from "@app/domains/domains";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import {
  ApprovalAuditAction,
  ApprovalPolicyType,
  ApprovalRequestStatus,
  TApprovalAccessService,
  TApprovalDecisionService,
  TApprovalRequestView,
  TApprovalType
} from "@app/domains/platform/approvals/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  TChatDeliveryService,
  TSlackInteractionHandler,
  TSlackInteractionResponse,
  TWorkflowIntegrationService,
  WorkflowIntegrationProvider
} from "@app/domains/platform/workflow-integrations/ce/module";
import { Event, TAuditLogServiceFactory, UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { containsLogUnsafeCharacters, LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { toApprovalActorContext } from "../approval-policy-fns";
import { isActiveOrgMember } from "../approval-request-fns";
import { TApprovalRequestSlackMessageDALFactory } from "./approval-request-slack-message-dal";
import { SlackApprovalAction } from "./approval-slack-dm-fns";

const DENY_MODAL_CALLBACK_ID = "approval_deny";
const DENY_REASON_BLOCK_ID = "reason";
const DENY_REASON_ACTION_ID = "value";
const MAX_DENY_REASON_LENGTH = 1000;

const SlackActorSchema = z.object({
  user: z.object({ id: z.string().max(64) }),
  team: z.object({ id: z.string().max(64) }).nullish()
});

const BlockActionsPayloadSchema = SlackActorSchema.extend({
  type: z.literal("block_actions"),
  trigger_id: z.string().max(256),
  actions: z
    .array(z.object({ action_id: z.string().max(255), value: z.string().max(2000).optional() }))
    .min(1)
    .max(10)
});

const ViewSubmissionPayloadSchema = SlackActorSchema.extend({
  type: z.literal("view_submission"),
  view: z.object({
    callback_id: z.string().max(255),
    private_metadata: z.string().max(3000),
    state: z.object({
      values: z.record(z.record(z.object({ value: z.string().max(3000).nullish() })))
    })
  })
});

const InteractionPayloadSchema = z.discriminatedUnion("type", [BlockActionsPayloadSchema, ViewSubmissionPayloadSchema]);

type TInteractionPayload = z.infer<typeof InteractionPayloadSchema>;

const parseInteractionPayload = (formBody: string): TInteractionPayload | null => {
  const rawPayload = new URLSearchParams(formBody).get("payload");
  if (!rawPayload) return null;
  try {
    const parsed = InteractionPayloadSchema.safeParse(JSON.parse(rawPayload));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const denyReasonOf = (payload: TInteractionPayload) =>
  payload.type === "view_submission" && payload.view.callback_id === DENY_MODAL_CALLBACK_ID
    ? (payload.view.state.values[DENY_REASON_BLOCK_ID]?.[DENY_REASON_ACTION_ID]?.value?.trim() ?? "")
    : null;

const isUnsafeDenyReason = (reason: string | null) =>
  Boolean(reason) && containsLogUnsafeCharacters(reason as string, { allowMultiline: true });

// Errors the approver can act on; anything else may carry internal details.
const isUserFacingError = (err: unknown): err is Error =>
  err instanceof BadRequestError ||
  err instanceof ForbiddenRequestError ||
  err instanceof NotFoundError ||
  err instanceof RuleViolationError ||
  err instanceof PermissionDeniedError ||
  err instanceof EntityNotFoundError ||
  err instanceof StateConflictError;

type TDecision = { messageId: string; slackUserId: string; slackTeamId?: string } & (
  | { approve: true }
  | { approve: false; comment?: string }
);

export type TApprovalSlackInteractionServiceDep = {
  approvalRequestSlackMessageDAL: Pick<TApprovalRequestSlackMessageDALFactory, "findById">;
  approvalReads: { findRequest(requestId: string): Promise<TApprovalRequestView | null> };
  workflowIntegrationService: Pick<TWorkflowIntegrationService, "findInOrg">;
  chatDeliveryService: Pick<TChatDeliveryService, "postSlackEphemeral" | "openSlackModal">;
  userDAL: Pick<TUserDALFactory, "findById">;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership" | "findById">;
  blocklistService: Pick<TBlocklistService, "findBlock">;
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  approvalDecisionService: Pick<TApprovalDecisionService, "approveRequest" | "rejectRequest">;
  approvalAccessService: Pick<TApprovalAccessService, "buildAuditEvent">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  findType: (type: string) => TApprovalType | undefined;
};

export type TApprovalSlackInteractionService = ReturnType<typeof approvalSlackInteractionServiceFactory>;

// Workflow Integrations verifies that a request came from Slack, then hands Approvals the form body.
export const approvalSlackInteractionServiceFactory = ({
  approvalRequestSlackMessageDAL,
  approvalReads,
  workflowIntegrationService,
  chatDeliveryService,
  userDAL,
  orgDAL,
  blocklistService,
  actorContextService,
  approvalDecisionService,
  approvalAccessService,
  auditLogService,
  findType
}: TApprovalSlackInteractionServiceDep) => {
  const $loadDecisionContext = async ({
    messageId,
    slackUserId,
    slackTeamId
  }: Pick<TDecision, "messageId" | "slackUserId" | "slackTeamId">) => {
    if (!z.string().uuid().safeParse(messageId).success) return null;
    const message = await approvalRequestSlackMessageDAL.findById(messageId);
    if (!message || message.slackUserId !== slackUserId) return null;

    const slackIntegration = await workflowIntegrationService.findInOrg({
      orgId: message.orgId,
      id: message.workflowIntegrationId,
      provider: WorkflowIntegrationProvider.Slack
    });
    if (!slackIntegration) return null;
    if (slackTeamId && slackIntegration.slackInstallation().teamId !== slackTeamId) return null;

    const tellApprover = async (text: string) => {
      const result = await chatDeliveryService.postSlackEphemeral({
        orgId: message.orgId,
        integrationId: message.workflowIntegrationId,
        channelId: message.slackChannelId,
        slackUserId: message.slackUserId,
        text
      });
      if (!result.integrationMissing && result.refusal) {
        logger.error(
          `Failed to reply to a Slack approver [messageId=${message.id}] [failure=${result.refusal.failure}] [slackError=${result.refusal.providerError ?? "none"}]`
        );
      }
    };

    return { message, tellApprover };
  };

  // Infisical Cloud's blocklist, which signed-in requests check in inject-actor-context.
  const $isBlocked = async ({ userId, orgId }: { userId: string; orgId: string }) => {
    const [user, org] = await Promise.all([userDAL.findById(userId), orgDAL.findById(orgId)]);
    if (!user || !org) return true;
    return Boolean(
      blocklistService.findBlock({
        orgIds: [org.id, org.rootOrgId].filter((id): id is string => Boolean(id)),
        userId: user.id,
        email: user.email ?? null
      })
    );
  };

  const $checkCanDecide = async ({
    message,
    tellApprover
  }: NonNullable<Awaited<ReturnType<typeof $loadDecisionContext>>>) => {
    const request = await approvalReads.findRequest(message.approvalRequestId);
    if (!request) {
      await tellApprover("This request no longer exists.");
      return null;
    }
    if (request.status !== ApprovalRequestStatus.Pending) {
      await tellApprover(`This request is already ${request.status}.`);
      return null;
    }
    const resource = findType(request.type);
    if (
      !resource?.allowsSlackDecisions ||
      !(await resource.allowsSlackDecisions(request, message.workflowIntegrationId))
    ) {
      await tellApprover(
        "Approving and denying from Slack is turned off for this request. Use View in Infisical to review it."
      );
      return null;
    }
    if (!(await isActiveOrgMember(orgDAL, message.userId, message.orgId)) || (await $isBlocked(message))) {
      await tellApprover("Your Infisical account can't review requests in this organization.");
      return null;
    }
    return request;
  };

  const $decide = async (decision: TDecision) => {
    const context = await $loadDecisionContext(decision);
    if (!context) {
      logger.warn(`Ignored a Slack approval action that did not match a DM we sent [messageId=${decision.messageId}]`);
      return;
    }
    const { message, tellApprover } = context;

    try {
      const request = await $checkCanDecide(context);
      if (!request) return;
      const policyType = request.type as ApprovalPolicyType;

      const user = await userDAL.findById(message.userId);
      if (!user) return;
      const actor = toApprovalActorContext(
        await actorContextService.forPrincipal({
          principal: {
            type: ActorType.USER,
            id: user.id,
            username: user.username,
            email: user.email ?? null,
            authMethod: null,
            isSuperAdmin: Boolean(user.superAdmin)
          },
          orgId: message.orgId
        })
      );

      const comment = decision.approve ? undefined : decision.comment;
      const { request: decided } = decision.approve
        ? await approvalDecisionService.approveRequest(request.id, {}, actor, policyType)
        : await approvalDecisionService.rejectRequest(request.id, { comment }, actor, policyType);

      const event = await approvalAccessService.buildAuditEvent({
        action: ApprovalAuditAction.RequestReviewed,
        request: decided,
        actorId: user.id,
        comment
      });
      if (event) {
        await auditLogService.createAuditLog({
          actor: {
            type: ActorType.USER,
            metadata: { userId: user.id, email: user.email, username: user.username }
          },
          userAgent: "Slack",
          userAgentType: UserAgentType.SLACK,
          orgId: message.orgId,
          projectId: decided.projectId,
          event: event as Event
        });
      }

      if (decision.approve && decided.status === ApprovalRequestStatus.Pending) {
        await tellApprover("You approved this request. It still needs approval from others.");
      }
    } catch (err) {
      const reason = isUserFacingError(err) && err.message ? err.message : "Something went wrong.";
      logger.warn(err, `A Slack approval action was refused [messageId=${message.id}]`);
      await tellApprover(`Couldn't ${decision.approve ? "approve" : "deny"} this request. ${reason}`);
    }
  };

  const $openDenyModal = async ({
    messageId,
    slackUserId,
    slackTeamId,
    triggerId
  }: {
    messageId: string;
    slackUserId: string;
    slackTeamId?: string;
    triggerId: string;
  }) => {
    const context = await $loadDecisionContext({ messageId, slackUserId, slackTeamId });
    if (!context || !(await $checkCanDecide(context))) return;
    const { message } = context;
    const opened = await chatDeliveryService.openSlackModal({
      orgId: message.orgId,
      integrationId: message.workflowIntegrationId,
      triggerId,
      view: {
        type: "modal",
        callback_id: DENY_MODAL_CALLBACK_ID,
        private_metadata: messageId,
        title: { type: "plain_text", text: "Deny Request" },
        submit: { type: "plain_text", text: "Deny" },
        close: { type: "plain_text", text: "Cancel" },
        blocks: [
          {
            type: "input",
            block_id: DENY_REASON_BLOCK_ID,
            optional: true,
            label: { type: "plain_text", text: "Reason" },
            element: {
              type: "plain_text_input",
              action_id: DENY_REASON_ACTION_ID,
              multiline: true,
              max_length: MAX_DENY_REASON_LENGTH
            }
          }
        ]
      }
    });
    if (opened.integrationMissing || opened.refusal) {
      logger.error(
        `Failed to open the Slack deny dialog [messageId=${messageId}] [failure=${opened.integrationMissing ? "integration-missing" : opened.refusal?.failure}]`
      );
      await context.tellApprover("Couldn't open the deny dialog. Use View in Infisical to deny this request.");
    }
  };

  // Runs before the acknowledgement: a modal shows field errors only from Slack's immediate response.
  const getImmediateResponse = (formBody: string): TSlackInteractionResponse | null => {
    const payload = parseInteractionPayload(formBody);
    if (!payload || !isUnsafeDenyReason(denyReasonOf(payload))) return null;
    return { response_action: "errors", errors: { [DENY_REASON_BLOCK_ID]: LOG_UNSAFE_TEXT_MESSAGE } };
  };

  // Slack drops a click it hasn't heard back about within 3 seconds, so the caller acknowledges first and runs this after.
  const handleInteraction = async (formBody: string) => {
    const payload = parseInteractionPayload(formBody);
    if (!payload) return;
    const slackUserId = payload.user.id;
    const slackTeamId = payload.team?.id;

    if (payload.type === "block_actions") {
      const [action] = payload.actions;
      if (!action.value) return;
      if (action.action_id === SlackApprovalAction.Approve) {
        await $decide({ messageId: action.value, slackUserId, slackTeamId, approve: true });
      } else if (action.action_id === SlackApprovalAction.Deny) {
        await $openDenyModal({ messageId: action.value, slackUserId, slackTeamId, triggerId: payload.trigger_id });
      }
      return;
    }

    const reason = denyReasonOf(payload);
    if (reason === null || isUnsafeDenyReason(reason)) return;
    await $decide({
      messageId: payload.view.private_metadata,
      slackUserId,
      slackTeamId,
      approve: false,
      comment: reason ? reason.slice(0, MAX_DENY_REASON_LENGTH) : undefined
    });
  };

  const handler: TSlackInteractionHandler = {
    immediateResponse: getImmediateResponse,
    handle: handleInteraction
  };
  return handler;
};
