import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

import { SLACK_CHANNEL_BOT_SCOPES, SLACK_DIRECT_MESSAGE_BOT_SCOPES } from "../../models/slack-installation";

// Requesting a scope the Slack app lacks fails the install, and the signing secret is what marks an instance's Slack
// app as updated for DMs (it also verifies their button clicks).
export const isSlackDirectMessagingConfigured = async (
  instanceConfigService: Pick<TInstanceConfigService, "getSlackCredentials">
) => Boolean((await instanceConfigService.getSlackCredentials()).signingSecret);

export const slackInstallScopes = async (instanceConfigService: Pick<TInstanceConfigService, "getSlackCredentials">) =>
  (await isSlackDirectMessagingConfigured(instanceConfigService))
    ? [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES]
    : SLACK_CHANNEL_BOT_SCOPES;

// Only a path inside the org it was issued for, so the OAuth redirect can't be pointed at another org or site.
export const isReturnPathInOrg = (orgId: string, returnTo?: string): returnTo is string =>
  Boolean(returnTo?.startsWith(`/organizations/${orgId}/`));
