import { randomBytes, randomUUID } from "node:crypto";

import {
  SLACK_CHANNEL_BOT_SCOPES,
  SLACK_DIRECT_MESSAGE_BOT_SCOPES,
  SlackInstallation
} from "../models/slack-installation";
import { WorkflowIntegration } from "../models/workflow-integration";

const suffix = () => randomUUID().slice(0, 8);

export const slackInstallation = (
  overrides: { teamId?: string; teamName?: string; botScopes?: string[]; slashCommandsEnabled?: boolean } = {}
) =>
  SlackInstallation.restore({
    teamId: overrides.teamId ?? `T${suffix()}`,
    teamName: overrides.teamName ?? `team-${suffix()}`,
    slackUserId: `U${suffix()}`,
    slackAppId: `A${suffix()}`,
    slackBotId: `B${suffix()}`,
    slackBotUserId: `U${suffix()}`,
    botScopes: overrides.botScopes ?? [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES],
    encryptedBotAccessToken: randomBytes(32),
    slashCommandsEnabled: overrides.slashCommandsEnabled ?? false
  });

export const slackIntegration = (input: {
  orgId: string;
  slug?: string;
  description?: string | null;
  installation?: SlackInstallation;
}) =>
  WorkflowIntegration.createSlack({
    orgId: input.orgId,
    slug: input.slug ?? `slack-${suffix()}`,
    description: input.description,
    installation: input.installation ?? slackInstallation()
  });

export const microsoftTeamsIntegration = (input: {
  orgId: string;
  slug?: string;
  description?: string | null;
  tenantId?: string;
}) =>
  WorkflowIntegration.createMicrosoftTeams({
    orgId: input.orgId,
    slug: input.slug ?? `teams-${suffix()}`,
    description: input.description,
    tenantId: input.tenantId ?? randomUUID()
  });
