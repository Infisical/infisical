import { z } from "zod";

import { TSlackPayload } from "@app/lib/slack/slack-webhook";
import { escapeSlackText } from "@app/services/alert/channels/alert-channel-slack-fns";
import {
  WorkflowIntegration,
  WorkflowIntegrationStatus
} from "@app/services/workflow-integration/workflow-integration-types";

import { PamAccessType, PamNotificationEvent } from "../pam/pam-enums";

const SLACK_REQUEST_COLOR = "#1f6feb";

export const escapeMarkdown = (text: string) => text.replace(/[\\`*_[\]()#+\-!>|~]/g, "\\$&");

const NotificationChannelsSchema = z.array(z.object({ id: z.string(), name: z.string() }));
const NotificationEventsSchema = z.array(z.nativeEnum(PamNotificationEvent));

export const parseNotificationChannels = (value: unknown) => {
  const result = NotificationChannelsSchema.safeParse(value);
  return result.success ? result.data : [];
};

export const parseNotificationEvents = (value: unknown) => {
  const result = NotificationEventsSchema.safeParse(value);
  return result.success ? result.data : [];
};

export type TFolderNotificationConfigRow = {
  workflowIntegrationId: string;
  integration: string;
  status: string;
  channels?: unknown;
  events?: unknown;
};

// Channel ids are merged per integration so overlapping configs can't post the same message twice
export const getSlackSendTargets = (configs: TFolderNotificationConfigRow[], event: PamNotificationEvent) => {
  const channelIdsByIntegration = new Map<string, Set<string>>();

  for (const config of configs) {
    const isSubscribed =
      config.integration === WorkflowIntegration.SLACK &&
      config.status === WorkflowIntegrationStatus.INSTALLED &&
      parseNotificationEvents(config.events).includes(event);

    if (isSubscribed) {
      const channelIds = parseNotificationChannels(config.channels).map((channel) => channel.id);
      if (channelIds.length) {
        const existing = channelIdsByIntegration.get(config.workflowIntegrationId) ?? new Set<string>();
        channelIds.forEach((id) => existing.add(id));
        channelIdsByIntegration.set(config.workflowIntegrationId, existing);
      }
    }
  }

  return [...channelIdsByIntegration.entries()].map(([workflowIntegrationId, channelIds]) => ({
    workflowIntegrationId,
    channelIds: [...channelIds]
  }));
};

export const buildPamAccessRequestSlackMessage = ({
  requesterName,
  accountName,
  folderName,
  accessType,
  duration,
  reason,
  approvalUrl
}: {
  requesterName: string;
  accountName: string;
  folderName: string;
  accessType?: PamAccessType;
  duration: string;
  reason?: string;
  approvalUrl: string;
}): TSlackPayload => {
  const accessLabel = accessType === PamAccessType.Credential ? "credential access" : "access";
  const summary = `${requesterName} requested ${accessLabel} to ${accountName}`;
  const fields: Array<{ type: "mrkdwn"; text: string }> = [
    { type: "mrkdwn", text: `*Requester:*\n${escapeSlackText(requesterName)}` },
    { type: "mrkdwn", text: `*Account:*\n${escapeSlackText(accountName)}` },
    ...(folderName ? [{ type: "mrkdwn" as const, text: `*Folder:*\n${escapeSlackText(folderName)}` }] : []),
    {
      type: "mrkdwn",
      text: `*Access Type:*\n${accessType === PamAccessType.Credential ? "Credentials" : "Session"}`
    },
    { type: "mrkdwn", text: `*Duration:*\n${escapeSlackText(duration)}` }
  ];

  return {
    text: escapeSlackText(summary),
    blocks: [{ type: "header", text: { type: "plain_text", text: "PAM Access Request", emoji: true } }],
    attachments: [
      {
        color: SLACK_REQUEST_COLOR,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `${escapeSlackText(summary)}.` } },
          { type: "section", fields },
          ...(reason
            ? [
                {
                  type: "section" as const,
                  text: { type: "mrkdwn" as const, text: `*Reason:*\n${escapeSlackText(reason)}` }
                }
              ]
            : []),
          {
            type: "actions",
            elements: [
              {
                type: "button",
                text: { type: "plain_text", text: "View in Infisical", emoji: true },
                url: approvalUrl
              }
            ]
          }
        ]
      }
    ]
  };
};
