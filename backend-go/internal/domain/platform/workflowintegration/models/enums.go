// Package models is an organization's install of a chat app (Slack or Microsoft Teams).
// Spec: backend/src/domains/platform/workflow-integrations/ce/models.
package models

// Provider is stored in workflow_integrations.integration.
type Provider string

const (
	ProviderSlack          Provider = "slack"
	ProviderMicrosoftTeams Provider = "microsoft-teams"
)

func (p Provider) displayName() string {
	if p == ProviderSlack {
		return "Slack"
	}
	return "Microsoft Teams"
}

// Status is stored in workflow_integrations.status. The column also allows "failed", which nothing writes.
type Status string

const (
	StatusPending   Status = "pending"
	StatusInstalled Status = "installed"
)

// ChatPostFailure is why one channel did not get a message. Clients map provider errors into these
// so callers never read provider codes.
type ChatPostFailure string

const (
	ChatPostNotInChannel    ChatPostFailure = "not-in-channel"
	ChatPostChannelNotFound ChatPostFailure = "channel-not-found"
	ChatPostArchived        ChatPostFailure = "archived"
	ChatPostAuthRejected    ChatPostFailure = "auth-rejected"
	ChatPostRateLimited     ChatPostFailure = "rate-limited"
	ChatPostUnreachable     ChatPostFailure = "unreachable"
	ChatPostOther           ChatPostFailure = "other"
)

// SlackReadiness is whether a Slack integration can send approver DMs or answer slash commands,
// and what to do when it can't.
type SlackReadiness string

const (
	SlackReady SlackReadiness = "ready"
	// The install predates the scopes: an admin reconnects it.
	SlackNeedsReconnect SlackReadiness = "needs-reconnect"
	// The instance's Slack app is not set up for the feature, so installs don't ask for the scopes.
	SlackInstanceNotConfigured SlackReadiness = "instance-not-configured"
)
