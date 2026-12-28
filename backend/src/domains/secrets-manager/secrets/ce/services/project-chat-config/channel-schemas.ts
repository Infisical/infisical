import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";

import { MicrosoftTeamsProjectChatConfig } from "../../models/microsoft-teams-project-chat-config";
import { SlackProjectChatConfig } from "../../models/slack-project-chat-config";

// For the project routers' request and response schemas: the same trimming and limits the models apply, so a request
// the route accepts is one the models accept.
const refusalAsIssue = <T>(sanitize: () => T, ctx: z.RefinementCtx): T => {
  try {
    return sanitize();
  } catch (error) {
    if (!(error instanceof RuleViolationError)) throw error;
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: error.message });
    return z.NEVER;
  }
};

// Bounds only for request bodies: a response must still load settings saved before the bounds existed.
const MAX_SLACK_CHANNELS_LENGTH = 2048;
const MAX_MICROSOFT_TEAMS_ID_LENGTH = 256;

const slackChannels = (channels: z.ZodString) =>
  channels
    .trim()
    .default("")
    .transform((value, ctx) => refusalAsIssue(() => SlackProjectChatConfig.sanitizeChannels(value), ctx));

const microsoftTeamsChannels = (id: z.ZodString) =>
  z
    .object({
      teamId: id,
      channelIds: z.array(id).min(1)
    })
    .optional()
    .transform((channels, ctx) =>
      refusalAsIssue(() => MicrosoftTeamsProjectChatConfig.sanitizeChannels(channels), ctx)
    );

export const slackChannelsSchema = slackChannels(z.string().max(MAX_SLACK_CHANNELS_LENGTH));

export const microsoftTeamsChannelsSchema = microsoftTeamsChannels(z.string().max(MAX_MICROSOFT_TEAMS_ID_LENGTH));

export const microsoftTeamsChannelsResponseSchema = microsoftTeamsChannels(z.string());
