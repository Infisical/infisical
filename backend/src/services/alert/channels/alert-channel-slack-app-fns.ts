import { ReadFrom } from "@app/domains/lib/data-access";
import { TPermissionCheck } from "@app/domains/platform/access-control/ce/module";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSet,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  ChatMessage,
  ChatPostFailure,
  TChatDeliveryService,
  WorkflowIntegrationProvider
} from "@app/domains/platform/workflow-integrations/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TSlackPayload } from "@app/lib/slack/slack-webhook";

import {
  ALERT_CHANNEL_HTTP_TIMEOUT,
  SlackAppChannelConfigSchema,
  TAlertChannelScopeDeps,
  TAlertChannelSendContext,
  TChannelResult
} from "../alert-channel-types";
import { buildSlackPayload } from "./alert-channel-slack-fns";

const SLACK_INTEGRATION_MISSING_MESSAGE =
  "The Slack integration this channel posts through no longer exists. Edit the alert and select another Slack integration.";

export const SLACK_APP_REQUIRED_ORG_PERMISSION: { permission: TPermissionCheck<OrgPermissionSet>; message: string } = {
  permission: { action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.Settings },
  message:
    "Posting through a Slack integration needs permission to read organization settings. Ask an organization admin, or use a Slack webhook URL instead."
};

// The SDK's default retry policy waits up to half an hour, which would stall the whole dispatch run.
const SLACK_LIMITS = { timeoutMs: ALERT_CHANNEL_HTTP_TIMEOUT, retries: 2 };

export const assertSlackAppConfigInScope = async (
  { orgId, config }: { orgId: string; config: Record<string, unknown> },
  { workflowIntegrationService }: TAlertChannelScopeDeps
) => {
  const { workflowIntegrationId } = SlackAppChannelConfigSchema.parse(config);
  // A replica can lag behind an integration that was connected moments ago.
  const slackIntegration = await workflowIntegrationService.findInOrg({
    orgId,
    id: workflowIntegrationId,
    provider: WorkflowIntegrationProvider.Slack,
    readFrom: ReadFrom.Primary
  });
  if (!slackIntegration) {
    throw new BadRequestError({
      message: `Slack integration with ID '${workflowIntegrationId}' was not found in this organization`
    });
  }
};

export const getSlackAppWorkflowIntegrationId = (config: Record<string, unknown>) =>
  SlackAppChannelConfigSchema.parse(config).workflowIntegrationId;

export const describeSlackPostError = (
  failure: ChatPostFailure,
  providerError: string | undefined,
  channelName: string
): string => {
  switch (failure) {
    case ChatPostFailure.NotInChannel:
      return `The Infisical app isn't in #${channelName}. Add it to the channel in Slack, then try again.`;
    case ChatPostFailure.ChannelNotFound:
      return `#${channelName} was not found. It may have been deleted, or it's a private channel the Infisical app isn't in.`;
    case ChatPostFailure.Archived:
      return `#${channelName} is archived.`;
    case ChatPostFailure.AuthRejected:
      return "Slack rejected the integration's access token. Reconnect the Slack integration under Integrations > Workflow Integrations in your organization.";
    case ChatPostFailure.RateLimited:
      return `Slack rate limited the message to #${channelName}.`;
    case ChatPostFailure.Unreachable:
      return `Could not reach Slack to post to #${channelName}.`;
    default:
      return providerError
        ? `Slack refused the message to #${channelName} (${providerError}).`
        : `Failed to post to #${channelName}.`;
  }
};

const $messageRememberer = (ctx: TAlertChannelSendContext, workflowIntegrationId: string, message: TSlackPayload) => {
  const targetId = ctx.payload.resolvableTargetId;
  const { alertSlackMessageDAL, kmsDataKeyService } = ctx.deps;
  const { orgId, resourceType } = ctx.payload.alert;
  let encryptedMessage: Promise<Buffer> | undefined;

  return async (slackChannelId: string, messageTs: string) => {
    if (!targetId || !alertSlackMessageDAL) return;
    try {
      encryptedMessage ??= kmsDataKeyService
        .createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId })
        .then(({ encryptor }) => encryptor({ plainText: Buffer.from(JSON.stringify(message)) }).cipherTextBlob);
      await alertSlackMessageDAL.create({
        orgId,
        alertId: ctx.payload.alert.id,
        alertChannelId: ctx.channelId,
        workflowIntegrationId,
        slackChannelId,
        messageTs,
        resourceType,
        targetId,
        encryptedMessage: await encryptedMessage
      });
    } catch (err) {
      encryptedMessage = undefined;
      // The message is already posted; failing here would post it again on retry.
      logger.error(
        err,
        `Failed to store Slack alert message for a later update [alertId=${ctx.payload.alert.id}] [channelId=${ctx.channelId}]`
      );
    }
  };
};

export enum SlackMessageUpdateResult {
  Updated = "updated",
  Gone = "gone",
  Retry = "retry"
}

// Slack rejects a bad edit the same way every time, so only outages, rate limits and auth are worth retrying; an auth
// error clears once an admin reconnects the Slack app.
const SLACK_RETRYABLE_ERRORS = ["internal_error", "fatal_error", "service_unavailable", "request_timeout"];
const RETRYABLE_FAILURES = [ChatPostFailure.AuthRejected, ChatPostFailure.RateLimited, ChatPostFailure.Unreachable];

export const updateSlackAppMessage = async (
  { chatDeliveryService }: { chatDeliveryService: Pick<TChatDeliveryService, "update"> },
  {
    orgId,
    workflowIntegrationId,
    slackChannelId,
    messageTs,
    message
  }: { orgId: string; workflowIntegrationId: string; slackChannelId: string; messageTs: string; message: TSlackPayload }
): Promise<{ result: SlackMessageUpdateResult; error?: string }> => {
  const update = await chatDeliveryService.update({
    orgId,
    integrationId: workflowIntegrationId,
    channelId: slackChannelId,
    messageId: messageTs,
    message: ChatMessage.slack(message),
    limits: SLACK_LIMITS
  });
  if (update.integrationMissing)
    return { result: SlackMessageUpdateResult.Gone, error: SLACK_INTEGRATION_MISSING_MESSAGE };
  if (update.updated) return { result: SlackMessageUpdateResult.Updated };

  const retryable =
    RETRYABLE_FAILURES.includes(update.failure) ||
    !update.providerError ||
    SLACK_RETRYABLE_ERRORS.includes(update.providerError);
  return {
    result: retryable ? SlackMessageUpdateResult.Retry : SlackMessageUpdateResult.Gone,
    error: update.providerError ?? update.failure
  };
};

export const sendSlackAppNotification = async (ctx: TAlertChannelSendContext): Promise<TChannelResult> => {
  const config = SlackAppChannelConfigSchema.parse(ctx.config);
  const payload = buildSlackPayload(ctx.payload);
  const result = await ctx.deps.chatDeliveryService.post({
    orgId: ctx.payload.alert.orgId,
    integrationId: config.workflowIntegrationId,
    message: ChatMessage.slack(payload),
    channelIds: config.channels.map((channel) => channel.id),
    limits: SLACK_LIMITS
  });
  if (result.integrationMissing) return { success: false, error: SLACK_INTEGRATION_MISSING_MESSAGE };

  const rememberMessage = $messageRememberer(ctx, config.workflowIntegrationId, payload);
  const nameOf = new Map(config.channels.map((channel) => [channel.id, channel.name]));
  const errors: string[] = [];
  for (const outcome of result.channels) {
    if (outcome.delivered) {
      // eslint-disable-next-line no-await-in-loop
      if (outcome.message?.messageId) await rememberMessage(outcome.message.channelId, outcome.message.messageId);
    } else {
      errors.push(
        describeSlackPostError(
          outcome.failure,
          outcome.providerError,
          nameOf.get(outcome.channelId) ?? outcome.channelId
        )
      );
    }
  }

  const error = [...new Set(errors)].join(" ");
  if (errors.length === config.channels.length) return { success: false, error };
  if (errors.length > 0) {
    logger.warn(
      `Alert Slack app channel had partial delivery failures [alertId=${ctx.payload.alert.id}] [channelId=${ctx.channelId}]: ${error}`
    );
    return { success: true, error };
  }
  return { success: true };
};
