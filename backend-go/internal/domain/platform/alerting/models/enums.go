package models

import "time"

type ChannelType string

const (
	ChannelEmail          ChannelType = "email"
	ChannelSlack          ChannelType = "slack"
	ChannelSlackApp       ChannelType = "slack-app"
	ChannelWebhook        ChannelType = "webhook"
	ChannelPagerDuty      ChannelType = "pagerduty"
	ChannelMicrosoftTeams ChannelType = "microsoft-teams"
	ChannelIncidentIO     ChannelType = "incident-io"
)

func (c ChannelType) Directed() bool { return c == ChannelEmail }

type PrincipalType string

const (
	PrincipalUser           PrincipalType = "user"
	PrincipalGroup          PrincipalType = "group"
	PrincipalEmail          PrincipalType = "email"
	PrincipalProjectMembers PrincipalType = "project-members"
	PrincipalProjectAdmins  PrincipalType = "project-admins"
	PrincipalApprovers      PrincipalType = "approvers"
)

type TriggerType string

const (
	TriggerScheduled TriggerType = "scheduled"
	TriggerEvent     TriggerType = "event"
)

type RunStatus string

const (
	RunSuccess RunStatus = "success"
	RunPartial RunStatus = "partial"
	RunFailed  RunStatus = "failed"
)

type PermissionAction string

const (
	PermissionRead   PermissionAction = "read"
	PermissionCreate PermissionAction = "create"
	PermissionEdit   PermissionAction = "edit"
	PermissionDelete PermissionAction = "delete"
)

type TelemetryAction string

const (
	TelemetryCreate TelemetryAction = "create"
	TelemetryUpdate TelemetryAction = "update"
	TelemetryDelete TelemetryAction = "delete"
)

type WebhookAuthType string

const (
	WebhookBearer WebhookAuthType = "bearer"
	WebhookBasic  WebhookAuthType = "basic"
	WebhookHeader WebhookAuthType = "header"
)

type MessageOutcome string

const (
	OutcomeApproved   MessageOutcome = "approved"
	OutcomeDenied     MessageOutcome = "denied"
	OutcomeBreakGlass MessageOutcome = "break-glass"
	OutcomeCancelled  MessageOutcome = "cancelled"
	OutcomeExpired    MessageOutcome = "expired"
)
const (
	DefaultDedupWindow      = 24 * time.Hour
	ScanLeadDays            = 1
	MaxChannelsPerAlert     = 10
	MaxAlertsPerResource    = 20
	MaxTargetIDsPerEvent    = 25
	MaxRecipientsPerChannel = 20
	MaxRecipientsPerMessage = 50
	MaxSlackAppChannels     = 20
	ChannelHTTPTimeout      = 7 * time.Second
	HistoryRetentionDays    = 90
	MaxDedupWindow          = (HistoryRetentionDays - 1) * 24 * time.Hour
)
