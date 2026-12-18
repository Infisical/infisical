// Stored in alert_channels.channelType and alert_history_target.channelType.
export enum AlertChannelType {
  Email = "email",
  Slack = "slack",
  SlackApp = "slack-app",
  Webhook = "webhook",
  PagerDuty = "pagerduty",
  MicrosoftTeams = "microsoft-teams",
  IncidentIo = "incident-io"
}

// Stored in alert_channel_recipients.principalType.
export enum AlertPrincipalType {
  User = "user",
  Group = "group",
  Email = "email",
  // Everyone in the channel's project at send time. principalId is the project id.
  ProjectMembers = "project-members",
  // Everyone holding the admin role in the channel's project at send time. principalId is the project id.
  ProjectAdmins = "project-admins",
  // Whoever approves the event's target, from the provider's findApprovers at send time. principalId is the project id.
  Approvers = "approvers"
}

// Stored in alerts.triggerType.
export enum AlertTriggerType {
  Scheduled = "scheduled",
  Event = "event"
}

// Stored in alert_history.status and alert_history_target.status.
export enum AlertRunStatus {
  Success = "success",
  Partial = "partial",
  Failed = "failed"
}

export enum AlertPermissionAction {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

export enum AlertTelemetryAction {
  Create = "create",
  Update = "update",
  Delete = "delete"
}

export enum WebhookAuthType {
  Bearer = "bearer",
  Basic = "basic",
  Header = "header"
}

// How a request an alert announced was closed, shown on its Slack message.
export enum AlertMessageOutcome {
  Approved = "approved",
  Denied = "denied",
  BreakGlass = "break-glass",
  Cancelled = "cancelled",
  Expired = "expired"
}

// The principal types whose principalId is the alert's own project, resolved to people at send time.
export const PROJECT_WIDE_PRINCIPAL_TYPES: string[] = [
  AlertPrincipalType.ProjectMembers,
  AlertPrincipalType.ProjectAdmins,
  AlertPrincipalType.Approvers
];

// Channel types that address individual principals, so they cannot deliver without recipients.
export const DIRECTED_ALERT_CHANNEL_TYPES: string[] = [AlertChannelType.Email];

export const DEFAULT_DEDUP_WINDOW_HOURS = 24;

// Providers scan this many days ahead of `alertBefore` so alerts fire at least `alertBefore` before expiry despite the
// daily poll. Keep it at or above the DailyAlertProcessing cadence.
export const ALERT_SCAN_LEAD_DAYS = 1;
export const ALERT_SCAN_LEAD_INTERVAL = "1 day";

export const MAX_CHANNELS_PER_ALERT = 10;
export const MAX_ALERTS_PER_RESOURCE = 20;
export const MAX_TARGET_IDS_PER_EVENT = 25;
export const MAX_RECIPIENTS_PER_CHANNEL = 20;
export const MAX_RECIPIENTS_PER_MESSAGE = 50;
export const MAX_SLACK_APP_CHANNELS = 20;

// Bounds each delivery request, so one slow destination can't stall a dispatch run.
export const ALERT_CHANNEL_HTTP_TIMEOUT_MS = 7 * 1000;

export const ALERT_HISTORY_RETENTION_DAYS = 90;

// A dedup window must end inside the history that is kept, or old deliveries stop counting.
export const MAX_DEDUP_WINDOW_HOURS = (ALERT_HISTORY_RETENTION_DAYS - 1) * 24;
