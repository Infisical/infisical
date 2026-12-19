import crypto from "node:crypto";

import { z } from "zod";

import { ReadFrom } from "@app/domains/lib/data-access";
import {
  buildResolvedSlackPayload,
  SlackMessageUpdateResult,
  TAlertProviderRegistry,
  updateSlackAppMessage
} from "@app/domains/platform/alerting/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import {
  ChatMessage,
  SlackDirectMessageReadiness,
  TChatDeliveryService
} from "@app/domains/platform/workflow-integrations/ce/module";
import { logger } from "@app/lib/logger";
import { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { ApprovalSlackMessage } from "../../models/approval-slack-message";
import { ApprovalRequestStatus } from "../../models/enums";
import { TApprovalSlackDirectMessage } from "../dependencies";
import { isActiveOrgMember, TActiveOrgMemberDeps } from "../helpers/active-org-member";
import { TApprovalsPoolStores } from "../helpers/approval-context";
import { withDecisionButtons, withoutDecisionButtons } from "../helpers/slack-decision-blocks";

export type TSendApprovalSlackDirectMessagesInput = {
  request: { id: string; organizationId: string };
  recipientUserIds: Set<string>;
  directMessage: TApprovalSlackDirectMessage;
  // Handles the request's close again, for a DM stored after the close was handled.
  requestCloseRewrite: () => Promise<void>;
};

export type TApprovalSlackDirectMessageService = {
  // One approver at a time, so callers don't await it on a request path.
  send(input: TSendApprovalSlackDirectMessagesInput): Promise<void>;
  // Rewrites the DMs about closed requests with the closed wording and no decision buttons. Returns one error per DM
  // Slack should be asked to update again.
  rewriteClosed(input: {
    orgId: string;
    projectId?: string | null;
    resourceType: string;
    targetIds: string[];
  }): Promise<string[]>;
};

export class ApprovalSlackDirectMessageService implements TApprovalSlackDirectMessageService {
  constructor(
    private readonly stores: Pick<TApprovalsPoolStores, "approvalSlackMessageStore" | "approvalRequestStore">,
    private readonly chatDeliveryService: Pick<
      TChatDeliveryService,
      "slackDirectMessageReadiness" | "sendSlackDirectMessage" | "update"
    >,
    // Encrypts the stored copy of each DM, which the close rewrite edits later.
    private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">,
    private readonly userService: Pick<TUserService, "listUsersByIds">,
    private readonly memberDeps: TActiveOrgMemberDeps,
    private readonly alertProviderRegistry: Pick<TAlertProviderRegistry, "get">
  ) {}

  async send({
    request,
    recipientUserIds,
    directMessage,
    requestCloseRewrite
  }: TSendApprovalSlackDirectMessagesInput): Promise<void> {
    if (recipientUserIds.size === 0) return;
    const orgId = request.organizationId;
    const { workflowIntegrationId } = directMessage;

    const readiness = await this.chatDeliveryService.slackDirectMessageReadiness({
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

    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    const users = await this.userService.listUsersByIds([...recipientUserIds]);

    const isStillPending = async () =>
      (await this.stores.approvalRequestStore.findById(request.id, { readFrom: ReadFrom.Primary }))?.status ===
      ApprovalRequestStatus.Pending;

    for (const user of users) {
      // eslint-disable-next-line no-await-in-loop
      if (!(await isStillPending())) return;
      // Slack is trusted to say who owns an email, so only an address Infisical has verified may receive decision buttons.
      if (!user.email || !user.isEmailVerified) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        if (!(await isActiveOrgMember(this.memberDeps, user.id, orgId))) continue;

        const messageId = crypto.randomUUID();
        const message = directMessage.allowDecisions
          ? withDecisionButtons(directMessage.message, messageId)
          : directMessage.message;

        // eslint-disable-next-line no-await-in-loop -- one approver at a time keeps us under Slack's per-workspace rate limit
        const sent = await this.chatDeliveryService.sendSlackDirectMessage({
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
        await this.stores.approvalSlackMessageStore.create(
          ApprovalSlackMessage.create({
            id: messageId,
            orgId,
            approvalRequestId: request.id,
            userId: user.id,
            workflowIntegrationId,
            slackUserId: sent.slackUserId,
            slackChannelId: sent.message.channelId,
            messageTs: sent.message.messageId,
            encryptedMessage: encryptor({ plainText: Buffer.from(JSON.stringify(message)) }).cipherTextBlob
          })
        );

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
  }

  async rewriteClosed({
    orgId,
    projectId,
    resourceType,
    targetIds
  }: {
    orgId: string;
    projectId?: string | null;
    resourceType: string;
    targetIds: string[];
  }): Promise<string[]> {
    const resolver = this.alertProviderRegistry.get(resourceType)?.messageResolver;
    if (!resolver) return [];

    const requestIds = targetIds.filter((targetId) => z.string().uuid().safeParse(targetId).success);
    if (requestIds.length === 0) return [];

    const messages = await this.stores.approvalSlackMessageStore.listByRequestIds(
      { orgId, approvalRequestIds: requestIds },
      { readFrom: ReadFrom.Primary }
    );
    if (messages.length === 0) return [];

    const resolutions = await resolver.resolveTargets({
      orgId,
      projectId,
      targetIds: [...new Set(messages.map((message) => message.approvalRequestId))]
    });
    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });

    const errors: string[] = [];
    for (const message of messages) {
      const resolution = resolutions.get(message.approvalRequestId);
      if (!resolution) continue;

      let original: TSlackPayload | null = null;
      try {
        original = JSON.parse(decryptor({ cipherTextBlob: message.encryptedMessage }).toString()) as TSlackPayload;
      } catch (err) {
        logger.error(err, `Failed to read a stored Slack approver DM [messageId=${message.id}]`);
      }

      const update = original
        ? // eslint-disable-next-line no-await-in-loop -- one message at a time keeps us under Slack's per-workspace rate limit
          await updateSlackAppMessage(
            { chatDeliveryService: this.chatDeliveryService },
            {
              orgId,
              workflowIntegrationId: message.workflowIntegrationId,
              slackChannelId: message.slackChannelId,
              messageTs: message.messageTs,
              message: buildResolvedSlackPayload(withoutDecisionButtons(original), resolution)
            }
          )
        : { result: SlackMessageUpdateResult.Gone, error: "unreadable stored message" };

      if (update.result === SlackMessageUpdateResult.Retry) {
        errors.push(`${message.slackChannelId}/${message.messageTs}: ${update.error ?? "unknown error"}`);
      } else {
        if (update.result === SlackMessageUpdateResult.Gone) {
          logger.warn(
            `Skipped updating a closed Slack approver DM [messageId=${message.id}] [reason=${update.error ?? "unknown"}]`
          );
        }
        // eslint-disable-next-line no-await-in-loop
        await this.stores.approvalSlackMessageStore.deleteById(message.id);
      }
    }
    return errors;
  }
}
