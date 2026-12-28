// Stored in workflow_integrations.integration.
export enum WorkflowIntegrationProvider {
  Slack = "slack",
  MicrosoftTeams = "microsoft-teams"
}

// Stored in workflow_integrations.status. The column also allows "failed", which nothing writes.
export enum WorkflowIntegrationStatus {
  Pending = "pending",
  Installed = "installed"
}

// Why one channel did not get a message. Clients map provider errors into these so callers never read provider codes.
export enum ChatPostFailure {
  NotInChannel = "not-in-channel",
  ChannelNotFound = "channel-not-found",
  Archived = "archived",
  AuthRejected = "auth-rejected",
  RateLimited = "rate-limited",
  Unreachable = "unreachable",
  Other = "other"
}

// Whether a Slack integration can send approver DMs, and what to do when it can't.
export enum SlackDirectMessageReadiness {
  Ready = "ready",
  // The install predates the DM scopes: an admin reconnects it.
  NeedsReconnect = "needs-reconnect",
  // The instance's Slack app has no signing secret, so installs don't ask for the DM scopes yet.
  InstanceNotConfigured = "instance-not-configured"
}

export enum SlackSlashCommandReadiness {
  Ready = "ready",
  // The install predates the commands scope: an admin reconnects it.
  NeedsReconnect = "needs-reconnect",
  // The instance admin hasn't said the instance's Slack app defines /infisical, so installs don't ask for the scope.
  InstanceNotConfigured = "instance-not-configured"
}
