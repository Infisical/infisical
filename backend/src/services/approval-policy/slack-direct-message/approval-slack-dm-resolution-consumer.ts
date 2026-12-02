import { z } from "zod";

import {
  EventResultStatus,
  runEventsConcurrentlyByKey,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { logger } from "@app/lib/logger";
import { TSlackPayload } from "@app/lib/slack/slack-webhook";
import { AlertEventPayloadSchema } from "@app/services/alert/alert-event-consumer";
import { TAlertProviderRegistry } from "@app/services/alert/alert-provider-registry";
import {
  SlackMessageUpdateResult,
  updateSlackAppMessage
} from "@app/services/alert/channels/alert-channel-slack-app-fns";
import { buildResolvedSlackPayload } from "@app/services/alert/channels/alert-channel-slack-fns";
import { TSlackIntegrationDALFactory } from "@app/services/slack/slack-integration-dal";

import { TApprovalRequestSlackMessageDALFactory } from "./approval-request-slack-message-dal";
import { withoutDecisionButtons } from "./approval-slack-dm-fns";

export const APPROVAL_SLACK_DM_RESOLUTION_CONSUMER = "approval-slack-dm-resolution";

const RESOLUTION_ORG_CONCURRENCY = 5;

export type TApprovalSlackDmResolutionConsumerDep = {
  alertProviderRegistry: Pick<TAlertProviderRegistry, "get" | "messageClosingKeys">;
  approvalRequestSlackMessageDAL: Pick<TApprovalRequestSlackMessageDALFactory, "findByRequestIds" | "deleteById">;
  slackIntegrationDAL: Pick<TSlackIntegrationDALFactory, "findByIdWithWorkflowIntegrationDetails">;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
};

export const approvalSlackDmResolutionConsumerFactory = ({
  alertProviderRegistry,
  approvalRequestSlackMessageDAL,
  slackIntegrationDAL,
  kmsDataKeyService
}: TApprovalSlackDmResolutionConsumerDep): TEventConsumer => {
  const resolveDirectMessages = async ({
    orgId,
    projectId,
    resourceType,
    targetIds
  }: {
    orgId: string;
    projectId?: string | null;
    resourceType: string;
    targetIds: string[];
  }): Promise<string[]> => {
    const resolver = alertProviderRegistry.get(resourceType)?.messageResolver;
    if (!resolver) return [];

    const requestIds = targetIds.filter((targetId) => z.string().uuid().safeParse(targetId).success);
    if (requestIds.length === 0) return [];

    const messages = await approvalRequestSlackMessageDAL.findByRequestIds(orgId, requestIds);
    if (messages.length === 0) return [];

    const resolutions = await resolver.resolveTargets({
      orgId,
      projectId,
      targetIds: [...new Set(messages.map((message) => message.approvalRequestId))]
    });
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });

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
            { slackIntegrationDAL, kmsDataKeyService },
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
        await approvalRequestSlackMessageDAL.deleteById(message.id);
      }
    }
    return errors;
  };

  const $handleEvent = async (event: TEvent): Promise<TEventConsumerResult> => {
    const { id } = event;
    const payload = AlertEventPayloadSchema.safeParse(event.data);
    if (!payload.success) {
      return { id, status: EventResultStatus.Failed, error: "Unreadable alert event payload" };
    }

    const errors = await resolveDirectMessages(payload.data);
    if (errors.length === 0) return { id, status: EventResultStatus.Delivered };
    return {
      id,
      status: event.isFinalAttempt ? EventResultStatus.Failed : EventResultStatus.Retry,
      error: errors.join("; ")
    };
  };

  return {
    name: APPROVAL_SLACK_DM_RESOLUTION_CONSUMER,
    dataSchema: AlertEventPayloadSchema,
    subscribesTo: (eventType: string) => alertProviderRegistry.messageClosingKeys().has(eventType),
    handle: (events: TEvent[]) =>
      runEventsConcurrentlyByKey(events, {
        keyOf: (event) => AlertEventPayloadSchema.safeParse(event.data).data?.orgId,
        concurrency: RESOLUTION_ORG_CONCURRENCY,
        handleEvent: $handleEvent
      })
  };
};
