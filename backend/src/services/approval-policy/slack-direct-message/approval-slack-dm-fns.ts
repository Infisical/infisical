import crypto from "node:crypto";

import { OrgMembershipStatus, TApprovalRequests } from "@app/db/schemas";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  ChatMessage,
  SlackDirectMessageReadiness,
  TChatDeliveryService
} from "@app/domains/platform/workflow-integrations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { TSlackBlock, TSlackPayload } from "@app/lib/slack/slack-webhook";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { ApprovalRequestStatus } from "../approval-policy-enums";
import { TApprovalRequestSlackMessageDALFactory } from "./approval-request-slack-message-dal";

export const SLACK_DECISION_BLOCK_ID = "approval_decision";

export enum SlackApprovalAction {
  Approve = "approval_approve",
  Deny = "approval_deny"
}

export type TApprovalSlackDirectMessage = {
  workflowIntegrationId: string;
  allowDecisions: boolean;
  message: TSlackPayload;
};

// What sending approver DMs needs, on top of the notification deps every approval type has.
export type TApprovalSlackDmDeps = {
  chatDeliveryService: Pick<TChatDeliveryService, "slackDirectMessageReadiness" | "sendSlackDirectMessage">;
  approvalRequestSlackMessageDAL: Pick<TApprovalRequestSlackMessageDALFactory, "create" | "findRequestStatus">;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership" | "findById">;
  // Encrypts the stored copy of each DM, which the close rewrite edits later.
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
};

// The same bar as signing in: a deactivated or not-yet-accepted member must not act on requests from Slack either.
export const isActiveOrgMember = async (
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership" | "findById">,
  userId: string,
  orgId: string
) => {
  const membership = await orgDAL.findEffectiveOrgMembership({
    actorType: ActorType.USER,
    actorId: userId,
    orgId,
    status: OrgMembershipStatus.Accepted
  });
  if (!membership?.isActive) return false;

  const org = await orgDAL.findById(orgId);
  if (!org) return false;
  if (!org.rootOrgId || org.rootOrgId === org.id) return true;
  // Signing in to a sub-org also needs an active membership in its root org.
  const rootMembership = await orgDAL.findEffectiveOrgMembership({
    actorType: ActorType.USER,
    actorId: userId,
    orgId: org.rootOrgId,
    acceptAnyStatus: true
  });
  return Boolean(rootMembership?.isActive);
};

const decisionBlock = (messageId: string): TSlackBlock => ({
  type: "actions",
  block_id: SLACK_DECISION_BLOCK_ID,
  elements: [
    {
      type: "button",
      text: { type: "plain_text", text: "Approve", emoji: true },
      action_id: SlackApprovalAction.Approve,
      value: messageId,
      style: "primary"
    },
    {
      type: "button",
      text: { type: "plain_text", text: "Deny", emoji: true },
      action_id: SlackApprovalAction.Deny,
      value: messageId,
      style: "danger"
    }
  ]
});

const withDecisionButtons = (message: TSlackPayload, messageId: string): TSlackPayload => {
  const attachments = message.attachments ?? [];
  if (attachments.length === 0) return { ...message, blocks: [...message.blocks, decisionBlock(messageId)] };
  const last = attachments[attachments.length - 1];
  const linkIndex = last.blocks.findIndex((block) => block.type === "actions");
  const blocks = [...last.blocks];
  blocks.splice(linkIndex === -1 ? blocks.length : linkIndex, 0, decisionBlock(messageId));
  return { ...message, attachments: [...attachments.slice(0, -1), { ...last, blocks }] };
};

export const withoutDecisionButtons = (message: TSlackPayload): TSlackPayload => {
  const isDecision = (block: TSlackBlock) => block.type === "actions" && block.block_id === SLACK_DECISION_BLOCK_ID;
  return {
    ...message,
    blocks: message.blocks.filter((block) => !isDecision(block)),
    attachments: message.attachments?.map((attachment) => ({
      ...attachment,
      blocks: attachment.blocks.filter((block) => !isDecision(block))
    }))
  };
};

export const sendApprovalSlackDirectMessages = async (
  {
    request,
    recipientUserIds,
    directMessage,
    requestCloseRewrite
  }: {
    request: TApprovalRequests;
    recipientUserIds: Set<string>;
    directMessage: TApprovalSlackDirectMessage;
    requestCloseRewrite: () => Promise<void>;
  },
  {
    chatDeliveryService,
    approvalRequestSlackMessageDAL,
    orgDAL,
    kmsDataKeyService,
    userDAL
  }: TApprovalSlackDmDeps & { userDAL: Pick<TUserDALFactory, "find"> }
) => {
  if (recipientUserIds.size === 0) return;
  const orgId = request.organizationId;
  const { workflowIntegrationId } = directMessage;

  const readiness = await chatDeliveryService.slackDirectMessageReadiness({
    orgId,
    integrationId: workflowIntegrationId
  });
  if (!readiness) {
    logger.warn(
      `Skipped Slack approver DMs: the Slack integration is gone [requestId=${request.id}] [workflowIntegrationId=${workflowIntegrationId}]`
    );
    return;
  }
  if (readiness !== SlackDirectMessageReadiness.Ready) {
    logger.warn(
      `Skipped Slack approver DMs: the Slack integration needs reconnecting to send DMs [requestId=${request.id}] [workflowIntegrationId=${workflowIntegrationId}]`
    );
    return;
  }

  const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });
  const users = await userDAL.find({ $in: { id: [...recipientUserIds] } });

  const isStillPending = async () =>
    (await approvalRequestSlackMessageDAL.findRequestStatus(request.id)) === ApprovalRequestStatus.Pending;

  for (const user of users) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await isStillPending())) return;
    // Slack is trusted to say who owns an email, so only an address Infisical has verified may receive decision buttons.
    if (!user.email || !user.isEmailVerified) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      if (!(await isActiveOrgMember(orgDAL, user.id, orgId))) continue;

      const messageId = crypto.randomUUID();
      const message = directMessage.allowDecisions
        ? withDecisionButtons(directMessage.message, messageId)
        : directMessage.message;

      // eslint-disable-next-line no-await-in-loop -- one approver at a time keeps us under Slack's per-workspace rate limit
      const sent = await chatDeliveryService.sendSlackDirectMessage({
        orgId,
        integrationId: workflowIntegrationId,
        email: user.email,
        message: ChatMessage.slack(message)
      });
      if (sent.status === "refused") {
        logger.error(
          `Failed to send a Slack approver DM [requestId=${request.id}] [userId=${user.id}] [failure=${sent.refusal.failure}] [slackError=${sent.refusal.providerError ?? "none"}]`
        );
        continue;
      }
      if (sent.status !== "sent") continue;

      // eslint-disable-next-line no-await-in-loop
      await approvalRequestSlackMessageDAL.create({
        // @ts-expect-error id is set up front because the posted buttons already carry it
        id: messageId,
        orgId,
        approvalRequestId: request.id,
        userId: user.id,
        workflowIntegrationId,
        slackUserId: sent.slackUserId,
        slackChannelId: sent.message.channelId,
        messageTs: sent.message.messageId,
        encryptedMessage: encryptor({ plainText: Buffer.from(JSON.stringify(message)) }).cipherTextBlob
      });

      // A close handled while this DM was in flight never saw its row, so the close is handled again for it.
      // eslint-disable-next-line no-await-in-loop
      if (!(await isStillPending())) {
        // eslint-disable-next-line no-await-in-loop
        await requestCloseRewrite();
        return;
      }
    } catch (err) {
      logger.error(err, `Failed to send a Slack approver DM [requestId=${request.id}] [userId=${user.id}]`);
    }
  }
};
