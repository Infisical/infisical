import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

import {
  SLACK_CHANNEL_BOT_SCOPES,
  SLACK_COMMAND_BOT_SCOPES,
  SLACK_DIRECT_MESSAGE_BOT_SCOPES
} from "../../models/slack-installation";

// Requesting a scope the Slack app lacks fails the install, and the signing secret is what marks an instance's Slack
// app as updated for DMs (it also verifies their button clicks).
export const isSlackDirectMessagingConfigured = async (instanceConfigService: TInstanceConfigService) =>
  Boolean((await instanceConfigService.getSlackCredentials()).signingSecret);

// The command also needs the DM scopes: its replies go to the person's DM with the app.
export const isSlackSlashCommandConfigured = async (instanceConfigService: TInstanceConfigService) =>
  (await isSlackDirectMessagingConfigured(instanceConfigService)) &&
  (await instanceConfigService.getSettings()).slackCommandsEnabled;

export const slackInstallScopes = async (instanceConfigService: TInstanceConfigService) => {
  if (!(await isSlackDirectMessagingConfigured(instanceConfigService))) return SLACK_CHANNEL_BOT_SCOPES;
  const scopes = [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES];
  return (await isSlackSlashCommandConfigured(instanceConfigService))
    ? [...scopes, ...SLACK_COMMAND_BOT_SCOPES]
    : scopes;
};

// Only a path inside the org it was issued for, so the OAuth redirect can't be pointed at another org or site.
export const isReturnPathInOrg = (orgId: string, returnTo?: string): returnTo is string =>
  Boolean(returnTo?.startsWith(`/organizations/${orgId}/`));
