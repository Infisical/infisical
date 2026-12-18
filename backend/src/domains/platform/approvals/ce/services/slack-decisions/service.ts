import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { StateConflictError } from "@app/domains/lib/errors";
import type { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import {
  TChatDeliveryService,
  TSlackInteractionHandler,
  TSlackInteractionResponse,
  TWorkflowIntegrationService,
  WorkflowIntegrationProvider
} from "@app/domains/platform/workflow-integrations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { isBadRequestError, isForbiddenError, isNotFoundError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import { containsLogUnsafeCharacters, LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";

import { ApprovalSlackMessage } from "../../models/approval-slack-message";
import { ApprovalAuditAction, ApprovalPolicyType, ApprovalRequestStatus } from "../../models/enums";
import { TApprovalAccessService } from "../access/service";
import { TApprovalDecisionService } from "../decisions/service";
import {
  TApprovalActor,
  TApprovalReads,
  TApprovalsBlocklist,
  TApprovalSlackDecisionLegacyPorts,
  TApprovalType
} from "../dependencies";
import { isActiveOrgMember, TActiveOrgMemberDeps } from "../helpers/active-org-member";
import { TApprovalsPoolStores } from "../helpers/approval-context";
import { SlackApprovalAction } from "../helpers/slack-decision-blocks";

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
  isBadRequestError(err) || isForbiddenError(err) || isNotFoundError(err) || err instanceof StateConflictError;

const toApprovalActor = (actor: TActorContext): TApprovalActor => ({
  ...actor,
  id: actor.principal.id,
  type: actor.principal.type,
  authMethod: actor.principal.type === ActorType.USER ? actor.principal.authMethod : null,
  orgId: actor.org.id
});

type TDecision = { messageId: string; slackUserId: string; slackTeamId?: string } & (
  | { approve: true }
  | { approve: false; comment?: string }
);

type TDecisionContext = { message: ApprovalSlackMessage; tellApprover: (text: string) => Promise<void> };

export type TApprovalSlackDecisionService = TSlackInteractionHandler;

// Approve and Deny clicks on an approver's Slack DM. Workflow Integrations verifies that a request came from Slack,
// then hands this the form body. A click acts as the approver the DM was sent to.
export class ApprovalSlackDecisionService implements TApprovalSlackDecisionService {
  constructor(
    private readonly stores: Pick<TApprovalsPoolStores, "approvalSlackMessageStore">,
    private readonly reads: Pick<TApprovalReads, "findRequest">,
    private readonly workflowIntegrationService: Pick<TWorkflowIntegrationService, "findInOrg">,
    private readonly chatDeliveryService: Pick<TChatDeliveryService, "postSlackEphemeral" | "openSlackModal">,
    private readonly userService: Pick<TUserService, "findUser">,
    private readonly organizationsService: Pick<TOrganizationsService, "findRootOrgId">,
    private readonly memberDeps: TActiveOrgMemberDeps,
    private readonly blocklist: TApprovalsBlocklist,
    private readonly approvalDecisionService: Pick<TApprovalDecisionService, "approveRequest" | "rejectRequest">,
    private readonly approvalAccessService: Pick<TApprovalAccessService, "buildAuditEvent">,
    private readonly findType: (type: string) => TApprovalType | undefined,
    private readonly ports: () => TApprovalSlackDecisionLegacyPorts
  ) {}

  // Runs before the acknowledgement: a modal shows field errors only from Slack's immediate response.
  // eslint-disable-next-line class-methods-use-this
  immediateResponse(formBody: string): TSlackInteractionResponse | null {
    const payload = parseInteractionPayload(formBody);
    if (!payload || !isUnsafeDenyReason(denyReasonOf(payload))) return null;
    return { response_action: "errors", errors: { [DENY_REASON_BLOCK_ID]: LOG_UNSAFE_TEXT_MESSAGE } };
  }

  // Slack drops a click it hasn't heard back about within 3 seconds, so the caller acknowledges first and runs this after.
  async handle(formBody: string): Promise<void> {
    const payload = parseInteractionPayload(formBody);
    if (!payload) return;
    const slackUserId = payload.user.id;
    const slackTeamId = payload.team?.id;

    if (payload.type === "block_actions") {
      const [action] = payload.actions;
      if (!action.value) return;
      if (action.action_id === SlackApprovalAction.Approve) {
        await this.decide({ messageId: action.value, slackUserId, slackTeamId, approve: true });
      } else if (action.action_id === SlackApprovalAction.Deny) {
        await this.openDenyModal({
          messageId: action.value,
          slackUserId,
          slackTeamId,
          triggerId: payload.trigger_id
        });
      }
      return;
    }

    const reason = denyReasonOf(payload);
    if (reason === null || isUnsafeDenyReason(reason)) return;
    await this.decide({
      messageId: payload.view.private_metadata,
      slackUserId,
      slackTeamId,
      approve: false,
      comment: reason ? reason.slice(0, MAX_DENY_REASON_LENGTH) : undefined
    });
  }

  private async loadDecisionContext({
    messageId,
    slackUserId,
    slackTeamId
  }: Pick<TDecision, "messageId" | "slackUserId" | "slackTeamId">): Promise<TDecisionContext | null> {
    if (!z.string().uuid().safeParse(messageId).success) return null;
    const message = await this.stores.approvalSlackMessageStore.findById(messageId);
    if (!message) return null;

    const slackIntegration = await this.workflowIntegrationService.findInOrg({
      orgId: message.orgId,
      id: message.workflowIntegrationId,
      provider: WorkflowIntegrationProvider.Slack
    });
    if (!slackIntegration) return null;
    if (slackTeamId && slackIntegration.slackInstallation().teamId !== slackTeamId) return null;

    const tell = (recipientSlackUserId: string) => async (text: string) => {
      const result = await this.chatDeliveryService.postSlackEphemeral({
        orgId: message.orgId,
        integrationId: message.workflowIntegrationId,
        channelId: message.slackChannelId,
        slackUserId: recipientSlackUserId,
        text
      });
      if (!result.integrationMissing && result.refusal) {
        logger.error(
          `Failed to reply to a Slack approver [messageId=${message.id}] [failure=${result.refusal.failure}] [slackError=${result.refusal.providerError ?? "none"}]`
        );
      }
    };

    if (!message.isSentTo(slackUserId)) {
      await tell(slackUserId)(
        "This approval request was sent to another approver, so you can't approve or deny it from this message."
      );
      return null;
    }

    return { message, tellApprover: tell(message.slackUserId) };
  }

  private async isBlocked({ userId, orgId }: { userId: string; orgId: string }): Promise<boolean> {
    const [user, rootOrgId] = await Promise.all([
      this.userService.findUser(userId),
      this.organizationsService.findRootOrgId(orgId)
    ]);
    if (!user || !rootOrgId) return true;
    return Boolean(
      this.blocklist.findBlock({
        orgIds: rootOrgId === orgId ? [orgId] : [orgId, rootOrgId],
        userId: user.id,
        email: user.email ?? null
      })
    );
  }

  private async checkCanDecide({ message, tellApprover }: TDecisionContext) {
    const request = await this.reads.findRequest(message.approvalRequestId);
    if (!request) {
      await tellApprover("This request no longer exists.");
      return null;
    }
    if (request.status !== ApprovalRequestStatus.Pending) {
      await tellApprover(`This request is already ${request.status}.`);
      return null;
    }
    const resource = this.findType(request.type);
    if (
      !resource?.allowsSlackDecisions ||
      !(await resource.allowsSlackDecisions(request, message.workflowIntegrationId))
    ) {
      await tellApprover(
        "Approving and denying from Slack is turned off for this request. Use View in Infisical to review it."
      );
      return null;
    }
    if (!(await isActiveOrgMember(this.memberDeps, message.userId, message.orgId)) || (await this.isBlocked(message))) {
      await tellApprover("Your Infisical account can't review requests in this organization.");
      return null;
    }
    return request;
  }

  private async decide(decision: TDecision): Promise<void> {
    const context = await this.loadDecisionContext(decision);
    if (!context) {
      logger.warn(`Ignored a Slack approval action that did not match a DM we sent [messageId=${decision.messageId}]`);
      return;
    }
    const { message, tellApprover } = context;

    try {
      const request = await this.checkCanDecide(context);
      if (!request) return;
      const policyType = request.type as ApprovalPolicyType;

      const user = await this.userService.findUser(message.userId);
      if (!user) return;
      const ports = this.ports();
      const actor = toApprovalActor(
        await ports.actorContextService.forPrincipal({
          principal: {
            type: ActorType.USER,
            id: user.id,
            username: user.username,
            email: user.email ?? null,
            authMethod: null,
            isSuperAdmin: user.isServerAdmin
          },
          orgId: message.orgId
        })
      );

      const comment = decision.approve ? undefined : decision.comment;
      const { request: decided } = decision.approve
        ? await this.approvalDecisionService.approveRequest(request.id, {}, actor, policyType)
        : await this.approvalDecisionService.rejectRequest(request.id, { comment }, actor, policyType);

      const event = await this.approvalAccessService.buildAuditEvent({
        action: ApprovalAuditAction.RequestReviewed,
        request: decided,
        actorId: user.id,
        comment
      });
      if (event) {
        await ports.recordReviewAuditLog({
          orgId: message.orgId,
          projectId: decided.projectId,
          user: { id: user.id, email: user.email, username: user.username },
          event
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
  }

  private async openDenyModal({
    messageId,
    slackUserId,
    slackTeamId,
    triggerId
  }: {
    messageId: string;
    slackUserId: string;
    slackTeamId?: string;
    triggerId: string;
  }): Promise<void> {
    const context = await this.loadDecisionContext({ messageId, slackUserId, slackTeamId });
    if (!context || !(await this.checkCanDecide(context))) return;
    const { message } = context;
    const opened = await this.chatDeliveryService.openSlackModal({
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
  }
}
