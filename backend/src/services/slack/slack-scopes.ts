export const SLACK_CHANNEL_BOT_SCOPES = ["chat:write.public", "chat:write", "channels:read", "groups:read"];

export const SLACK_DIRECT_MESSAGE_BOT_SCOPES = ["im:write", "users:read", "users:read.email"];

export const hasSlackDirectMessageScopes = (botScopes?: string[] | null) =>
  Boolean(botScopes) && SLACK_DIRECT_MESSAGE_BOT_SCOPES.every((scope) => botScopes!.includes(scope));

export enum SlackDirectMessageReadiness {
  Ready = "ready",
  NeedsReconnect = "needs-reconnect",
  InstanceNotConfigured = "instance-not-configured"
}

// Only a path inside the org it was issued for, so the OAuth redirect can't be pointed at another org or site.
export const isReturnPathInOrg = (orgId: string, returnTo?: string): returnTo is string =>
  Boolean(returnTo?.startsWith(`/organizations/${orgId}/`));
