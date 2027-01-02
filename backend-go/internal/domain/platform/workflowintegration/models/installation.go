package models

import (
	"slices"
	"time"
)

var (
	SlackChannelBotScopes = []string{"chat:write.public", "chat:write", "channels:read", "groups:read"}
	// Approver DMs need these on top of the channel scopes. Requesting a scope the Slack app lacks fails the install.
	SlackDirectMessageBotScopes = []string{"im:write", "users:read", "users:read.email"}
	// The /infisical slash command. Requested only once the instance admin says the Slack app defines it.
	SlackCommandBotScopes = []string{"commands"}
)

// SlackInstallation is what a Slack workspace install gave us. Replaced whole on reinstall.
type SlackInstallation struct {
	TeamID         string
	TeamName       string
	SlackUserID    string
	SlackAppID     string
	SlackBotID     string
	SlackBotUserID string
	// BotScopes is what the bot was granted at install; empty for an install that predates tracking them.
	BotScopes []string
	// EncryptedBotAccessToken is encrypted with the organization's data key.
	EncryptedBotAccessToken []byte
	// At most one install per workspace and organization answers /infisical.
	SlashCommandsEnabled bool
}

func (s SlackInstallation) holds(scopes []string) bool {
	for _, scope := range scopes {
		if !slices.Contains(s.BotScopes, scope) {
			return false
		}
	}
	return true
}

// CanSendDirectMessages is false for an install from before DMs, or from a Slack app without the DM scopes.
func (s SlackInstallation) CanSendDirectMessages() bool { return s.holds(SlackDirectMessageBotScopes) }

func (s SlackInstallation) CanReceiveCommands() bool {
	return s.holds(SlackCommandBotScopes) && s.CanSendDirectMessages()
}

type MicrosoftTeamsTokenKind string

const (
	// Microsoft Graph, issued by the customer's tenant: app catalog, teams and channels.
	MicrosoftTeamsTokenGraph MicrosoftTeamsTokenKind = "graph"
	// Bot Framework, issued by the botframework.com tenant: posting to channels.
	MicrosoftTeamsTokenBotFramework MicrosoftTeamsTokenKind = "bot-framework"
)

// A token this close to expiry is fetched again rather than reused.
const tokenRefreshMargin = 5 * time.Minute

// MicrosoftTeamsInstallation is a tenant's Teams install. Both tokens are encrypted with the
// organization's data key. Each change returns a new value.
type MicrosoftTeamsInstallation struct {
	TenantID string
	// InternalTeamsAppID is the app's ID in the tenant's catalog, known once the bot is installed there.
	InternalTeamsAppID      *string
	EncryptedAccessToken    []byte
	AccessTokenExpiresAt    *time.Time
	EncryptedBotAccessToken []byte
	BotAccessTokenExpiresAt *time.Time
}

// CachedToken is the stored token of this kind if it is still good for more than five minutes, else nil.
func (m MicrosoftTeamsInstallation) CachedToken(kind MicrosoftTeamsTokenKind, now time.Time) []byte {
	token, expiresAt := m.EncryptedBotAccessToken, m.BotAccessTokenExpiresAt
	if kind == MicrosoftTeamsTokenGraph {
		token, expiresAt = m.EncryptedAccessToken, m.AccessTokenExpiresAt
	}
	if len(token) == 0 || expiresAt == nil || !expiresAt.After(now.Add(tokenRefreshMargin)) {
		return nil
	}
	return token
}

func (m MicrosoftTeamsInstallation) WithToken(kind MicrosoftTeamsTokenKind, encryptedToken []byte, expiresAt time.Time) MicrosoftTeamsInstallation {
	if kind == MicrosoftTeamsTokenGraph {
		m.EncryptedAccessToken, m.AccessTokenExpiresAt = encryptedToken, &expiresAt
	} else {
		m.EncryptedBotAccessToken, m.BotAccessTokenExpiresAt = encryptedToken, &expiresAt
	}
	return m
}

func (m MicrosoftTeamsInstallation) WithInternalAppID(internalTeamsAppID string) MicrosoftTeamsInstallation {
	m.InternalTeamsAppID = &internalTeamsAppID
	return m
}
