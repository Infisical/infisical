import RE2 from "re2";
import { z } from "zod";

import {
  ChatMessage,
  ChatPostFailure,
  TChatDeliveryService
} from "@app/domains/platform/workflow-integrations/ce/module";
import type { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { ALERT_CHANNEL_HTTP_TIMEOUT_MS, MAX_SLACK_APP_CHANNELS } from "../../../models/enums";

// Public (C) and private (G) channel IDs only, so a channel can't be pointed at a user (U) or DM (D).
const slackChannelIdRegex = new RE2("^[CG][A-Z0-9]{1,31}$");

export const SlackAppChannelConfigSchema = z.object({
  workflowIntegrationId: z.string().uuid("Select a Slack integration"),
  channels: z
    .array(
      z.object({
        id: z
          .string()
          .trim()
          .refine((id) => slackChannelIdRegex.test(id), "Enter a Slack channel ID, such as C0123ABCD"),
        name: z.string().trim().min(1).max(80)
      })
    )
    .min(1, "Select at least one Slack channel")
    .max(MAX_SLACK_APP_CHANNELS, `Select at most ${MAX_SLACK_APP_CHANNELS} Slack channels`)
    .refine((channels) => new Set(channels.map((channel) => channel.id)).size === channels.length, {
      message: "Each Slack channel can only be selected once"
    })
});

export type TSlackAppChannelConfig = z.infer<typeof SlackAppChannelConfigSchema>;

// The SDK's default retry policy waits up to half an hour, which would stall the whole dispatch run.
export const SLACK_APP_LIMITS = { timeoutMs: ALERT_CHANNEL_HTTP_TIMEOUT_MS, retries: 2 };

export const SLACK_INTEGRATION_MISSING_MESSAGE =
  "The Slack integration this channel posts through no longer exists. Edit the alert and select another Slack integration.";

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

export enum SlackMessageUpdateResult {
  Updated = "updated",
  Gone = "gone",
  Retry = "retry"
}

// Slack rejects a bad edit the same way every time, so only outages, rate limits and auth are worth retrying; an auth
// error clears once an admin reconnects the Slack app.
const SLACK_RETRYABLE_ERRORS = ["internal_error", "fatal_error", "service_unavailable", "request_timeout"];
const RETRYABLE_FAILURES = [ChatPostFailure.AuthRejected, ChatPostFailure.RateLimited, ChatPostFailure.Unreachable];

// Replaces a message the Slack app posted, and says whether a failed edit is worth retrying.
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
    limits: SLACK_APP_LIMITS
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
