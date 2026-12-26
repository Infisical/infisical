package slack

import (
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/id"
)

// ControlPlane is a test's view of one Slack workspace.
type ControlPlane struct {
	*fakenet.Scope[Workspace]

	// Code is the authorization code Slack would put on the redirect back to Infisical.
	Code string
}

// BotToken is the token the code is redeemed into.
func (cp *ControlPlane) BotToken() string { return botTokenPrefix + cp.Code }

func Open(tt *testing.T, adminURL, code string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{Scope: fakenet.Open[Workspace](tt, adminURL, Service.Host(), code), Code: code}
}

// NewWorkspace is an admin finishing Slack's consent page for a workspace of its own: it
// returns the workspace with the code to hand to Infisical's callback. The code carries
// the test binary's prefix so the workspace's events reach this binary.
func NewWorkspace(tt *testing.T, adminURL string, fragments ...any) *ControlPlane {
	tt.Helper()
	code := id.Nonce()
	fakenet.Track(tt, adminURL, Service.Host(), code)
	cp := Open(tt, adminURL, code)
	cp.Seed(tt, WithTeam("T"+strings.ToUpper(id.Hex(5)), "Acme"))
	cp.Seed(tt, fragments...)
	return cp
}

// MessagesIn is what the workspace accepted for a channel, oldest first.
func (cp *ControlPlane) MessagesIn(tt *testing.T, channelID string) []Message {
	tt.Helper()
	var out []Message
	for _, m := range cp.State(tt).Messages {
		if m.Channel == channelID {
			out = append(out, m)
		}
	}
	return out
}

// WithTeam is a seed fragment naming the workspace's team.
func WithTeam(teamID, name string) any { return Workspace{Team: Team{ID: teamID, Name: name}} }

// WithChannels is a seed fragment adding channels.
func WithChannels(channels ...Channel) any { return Workspace{Channels: channels} }

// WithUsers is a seed fragment adding members of the workspace.
func WithUsers(users ...User) any { return Workspace{Users: users} }

// WithGrantedScopes is a seed fragment for an install that grants only these scopes.
func WithGrantedScopes(scopes string) any { return Workspace{GrantedScopes: scopes} }

// WithMoreInstalls is a seed fragment letting n more organizations redeem the workspace's code.
func WithMoreInstalls(n int) any { return Workspace{MoreInstalls: n} }

// DirectMessageChannel is the id of the bot's DM with a user, once conversations.open made it.
func DirectMessageChannel(userID string) string { return "D" + userID }

// View is the modal views.open returned this id for, as last sent.
func (cp *ControlPlane) View(tt *testing.T, viewID string) View {
	tt.Helper()
	for _, v := range cp.State(tt).Views {
		if v.ID == viewID {
			return v
		}
	}
	tt.Fatalf("no view %s in the workspace", viewID)
	return View{}
}

// WithPageSize is a seed fragment capping conversations.list pages.
func WithPageSize(n int) any { return Workspace{PageSize: n} }

type AppInstalled struct {
	TeamID string `json:"teamId"`
}

type MessagePosted struct {
	Channel  string `json:"channel"`
	Ts       string `json:"ts"`
	ThreadTs string `json:"threadTs,omitempty"`
	Text     string `json:"text"`
}

type MessageUpdated struct {
	Channel string `json:"channel"`
	Ts      string `json:"ts"`
	Text    string `json:"text"`
}

type EphemeralPosted struct {
	Channel string `json:"channel"`
	User    string `json:"user"`
	Text    string `json:"text"`
}

type ViewOpened struct {
	ViewID          string `json:"viewId"`
	TriggerID       string `json:"triggerId"`
	CallbackID      string `json:"callbackId,omitempty"`
	PrivateMetadata string `json:"privateMetadata,omitempty"`
}

// Updates counts the view's updates so far, so a test can wait for the nth.
type ViewUpdated struct {
	ViewID  string `json:"viewId"`
	Updates int    `json:"updates"`
}

func (AppInstalled) EventName() string    { return "slack.app-installed" }
func (MessagePosted) EventName() string   { return "slack.message-posted" }
func (MessageUpdated) EventName() string  { return "slack.message-updated" }
func (EphemeralPosted) EventName() string { return "slack.ephemeral-posted" }
func (ViewOpened) EventName() string      { return "slack.view-opened" }
func (ViewUpdated) EventName() string     { return "slack.view-updated" }
