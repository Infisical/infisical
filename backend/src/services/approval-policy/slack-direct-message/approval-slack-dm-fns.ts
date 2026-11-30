import crypto from "node:crypto";

import { ErrorCode, WebClient } from "@slack/web-api";

import { OrgMembershipStatus, TApprovalRequests } from "@app/db/schemas";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { TSlackBlock, TSlackPayload } from "@app/lib/slack/slack-webhook";
import { createSlackAppClient } from "@app/services/alert/channels/alert-channel-slack-app-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TSlackIntegrationDALFactory } from "@app/services/slack/slack-integration-dal";
import { hasSlackDirectMessageScopes } from "@app/services/slack/slack-scopes";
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

export type TApprovalSlackDmStores = {
  approvalRequestSlackMessageDAL: Pick<
    TApprovalRequestSlackMessageDALFactory,
    "create" | "deleteById" | "findRequestStatus"
  >;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership">;
};

export type TApprovalSlackDmDeps = {
  slackIntegrationDAL: Pick<TSlackIntegrationDALFactory, "findByIdWithWorkflowIntegrationDetails">;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  userDAL: Pick<TUserDALFactory, "find">;
  slackDirectMessageStores?: TApprovalSlackDmStores;
};

// The same bar as signing in: a deactivated or not-yet-accepted member must not act on requests from Slack either.
export const isActiveOrgMember = async (
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership">,
  userId: string,
  orgId: string
) => {
  const membership = await orgDAL.findEffectiveOrgMembership({
    actorType: ActorType.USER,
    actorId: userId,
    orgId,
    status: OrgMembershipStatus.Accepted
  });
  return Boolean(membership?.isActive);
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

const slackErrorOf = (err: unknown) => {
  const { code, data } = (err ?? {}) as { code?: string; data?: { error?: string } };
  return code === ErrorCode.PlatformError ? data?.error : undefined;
};

export const lookUpSlackUserByEmail = async (
  client: WebClient,
  email: string
): Promise<{ id: string; handle: string } | null> => {
  try {
    const { user } = await client.users.lookupByEmail({ email });
    if (!user?.id || user.deleted || user.is_bot) return null;
    return { id: user.id, handle: user.name ?? "" };
  } catch (err) {
    if (slackErrorOf(err) === "users_not_found") return null;
    throw err;
  }
};

export const sendApprovalSlackDirectMessages = async (
  {
    request,
    recipientUserIds,
    directMessage
  }: { request: TApprovalRequests; recipientUserIds: Set<string>; directMessage: TApprovalSlackDirectMessage },
  { slackIntegrationDAL, kmsDataKeyService, userDAL, slackDirectMessageStores }: TApprovalSlackDmDeps
) => {
  if (recipientUserIds.size === 0 || !slackDirectMessageStores) return;
  const { approvalRequestSlackMessageDAL, orgDAL } = slackDirectMessageStores;
  const orgId = request.organizationId;

  const slackIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(
    directMessage.workflowIntegrationId
  );
  if (!slackIntegration || slackIntegration.orgId !== orgId) {
    logger.warn(
      `Skipped Slack approver DMs: the Slack integration is gone [requestId=${request.id}] [workflowIntegrationId=${directMessage.workflowIntegrationId}]`
    );
    return;
  }
  if (!hasSlackDirectMessageScopes(slackIntegration.botScopes)) {
    logger.warn(
      `Skipped Slack approver DMs: the Slack integration needs reconnecting to send DMs [requestId=${request.id}] [workflowIntegrationId=${directMessage.workflowIntegrationId}]`
    );
    return;
  }

  const client = await createSlackAppClient(
    { slackIntegrationDAL, kmsDataKeyService },
    orgId,
    directMessage.workflowIntegrationId
  );
  if (!client) return;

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
      // eslint-disable-next-line no-await-in-loop -- one approver at a time keeps us under Slack's per-workspace rate limit
      const slackUserId = (await lookUpSlackUserByEmail(client, user.email))?.id;
      if (!slackUserId) continue;

      // eslint-disable-next-line no-await-in-loop
      const opened = await client.conversations.open({ users: slackUserId });
      const slackChannelId = opened.channel?.id;
      if (!slackChannelId) continue;

      const messageId = crypto.randomUUID();
      const message = directMessage.allowDecisions
        ? withDecisionButtons(directMessage.message, messageId)
        : directMessage.message;

      // eslint-disable-next-line no-await-in-loop
      const posted = await client.chat.postMessage({
        channel: slackChannelId,
        text: message.text,
        blocks: message.blocks,
        attachments: message.attachments
      });
      if (!posted.ts) continue;

      // eslint-disable-next-line no-await-in-loop
      await approvalRequestSlackMessageDAL.create({
        // @ts-expect-error id is set up front because the posted buttons already carry it
        id: messageId,
        orgId,
        approvalRequestId: request.id,
        userId: user.id,
        workflowIntegrationId: directMessage.workflowIntegrationId,
        slackUserId,
        slackChannelId: posted.channel ?? slackChannelId,
        messageTs: posted.ts,
        encryptedMessage: encryptor({ plainText: Buffer.from(JSON.stringify(message)) }).cipherTextBlob
      });

      // A close handled while this DM was in flight never saw its row, so this DM is rewritten here instead.
      // eslint-disable-next-line no-await-in-loop
      if (!(await isStillPending())) {
        const closed = withoutDecisionButtons(message);
        // eslint-disable-next-line no-await-in-loop
        await client.chat.update({
          channel: posted.channel ?? slackChannelId,
          ts: posted.ts,
          text: closed.text,
          blocks: [
            ...closed.blocks,
            {
              type: "context",
              elements: [{ type: "mrkdwn", text: "This request is closed. Open it in Infisical to see the outcome." }]
            }
          ],
          attachments: closed.attachments
        });
        // eslint-disable-next-line no-await-in-loop
        await approvalRequestSlackMessageDAL.deleteById(messageId);
        return;
      }
    } catch (err) {
      logger.error(
        err,
        `Failed to send a Slack approver DM [requestId=${request.id}] [userId=${user.id}] [slackError=${slackErrorOf(err) ?? "none"}]`
      );
    }
  }
};
