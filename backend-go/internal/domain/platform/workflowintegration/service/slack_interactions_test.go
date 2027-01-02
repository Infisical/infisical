package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/url"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/slack"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	workflowtest "github.com/infisical/api/internal/domain/platform/workflowintegration/testing"
)

var slackTestTime = time.Unix(1800000000, 0)

func slackTestInteractions(t *testing.T, config *fakeSlackConfig, st SlackCommandStore) *SlackInteractions {
	t.Helper()
	svc := NewSlackInteractions(t.Context(), slog.New(slog.DiscardHandler), &SlackInteractionDeps{
		Config: config, Store: st, Now: func() time.Time { return slackTestTime },
	})
	t.Cleanup(svc.Stop)
	return svc
}

func slackTestSignature(secret, timestamp, raw string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("v0:" + timestamp + ":" + raw))
	return "v0=" + hex.EncodeToString(mac.Sum(nil))
}

func TestSlackSignature_AcceptsOnlyValidFreshSignedBody(t *testing.T) {
	const secret, raw = "test signing secret", "payload=%7B%7D"
	config := &fakeSlackConfig{credentials: slack.Credentials{SigningSecret: secret}}
	svc := slackTestInteractions(t, config, nil)
	timestamp := strconv.FormatInt(slackTestTime.Unix(), 10)
	signature := slackTestSignature(secret, timestamp, raw)
	for _, tc := range []struct {
		body, timestamp, signature string
		valid                      bool
	}{
		{raw, timestamp, signature, true},
		{raw + "+", timestamp, signature, false},
		{raw, timestamp, slackTestSignature("other", timestamp, raw), false},
		{raw, "", signature, false},
		{raw, timestamp, "", false},
		{raw, "bad", signature, false},
	} {
		got, err := svc.IsSignatureValid(t.Context(), []byte(tc.body), tc.timestamp, tc.signature)
		require.NoError(t, err)
		require.Equal(t, tc.valid, got)
	}
	for _, offset := range []time.Duration{-301 * time.Second, -300 * time.Second, 300 * time.Second, 301 * time.Second} {
		ts := strconv.FormatInt(slackTestTime.Add(offset).Unix(), 10)
		got, err := svc.IsSignatureValid(t.Context(), []byte(raw), ts, slackTestSignature(secret, ts, raw))
		require.NoError(t, err)
		require.Equal(t, offset.Abs() <= 300*time.Second, got)
	}
	config.credentials.SigningSecret = ""
	got, err := svc.IsSignatureValid(t.Context(), []byte(raw), timestamp, signature)
	require.NoError(t, err)
	require.False(t, got)
}

func TestSlackInteractions_RouteAndAcknowledge(t *testing.T) {
	svc := slackTestInteractions(t, nil, nil)
	forms := make(chan string, 4)
	handle := func(_ context.Context, form string) error { forms <- form; return nil }
	require.NoError(t, svc.RegisterHandler(SlackInteractionHandler{Prefix: "alerts_", Handle: handle}))
	for _, prefix := range []string{"alerts_", "alerts", "alerts_nested_"} {
		require.Error(t, svc.RegisterHandler(SlackInteractionHandler{Prefix: prefix, Handle: handle}))
	}
	require.NoError(t, svc.RegisterHandler(SlackInteractionHandler{
		Prefix: "validate_", Handle: handle,
		ImmediateResponse: func(context.Context, string) (json.RawMessage, error) {
			return json.RawMessage(`{"response_action":"errors","errors":{"field":"Required"}}`), nil
		},
	}))
	form := func(payload string) string { return url.Values{"payload": {payload}}.Encode() }
	for _, body := range []string{
		form(`{"type":"block_actions","actions":[{"action_id":"alerts_button"}]}`),
		form(`{"type":"block_suggestion","action_id":"alerts_options"}`),
		form(`{"type":"view_submission","view":{"callback_id":"alerts_modal"}}`),
		form(`{"type":"view_closed","view":{"callback_id":"alerts_modal"}}`),
	} {
		response, err := svc.Acknowledge(t.Context(), body)
		require.NoError(t, err)
		require.Empty(t, response)
		select {
		case got := <-forms:
			require.Equal(t, body, got)
		case <-time.After(time.Second):
			t.Fatal("interaction handler did not run")
		}
	}
	for _, body := range []string{"", form("invalid"), form(`{"type":"block_actions","actions":[]}`), form(`{"type":"block_suggestion","action_id":"unclaimed"}`)} {
		response, err := svc.Acknowledge(t.Context(), body)
		require.NoError(t, err)
		require.Empty(t, response)
	}
	response, err := svc.Acknowledge(t.Context(), form(`{"type":"view_submission","view":{"callback_id":"validate_modal"}}`))
	require.NoError(t, err)
	require.JSONEq(t, `{"response_action":"errors","errors":{"field":"Required"}}`, string(response))
	svc.Stop()
	require.Empty(t, forms)
}

func TestSlackCommands_DispatchesOneReadyIntegrationPerOrg(t *testing.T) {
	config := &fakeSlackConfig{commands: true}
	st := workflowtest.NewFake()
	svc := slackTestInteractions(t, config, st)
	invocations := make(chan SlackCommandInvocation, 1)
	handle := func(_ context.Context, inv SlackCommandInvocation) error { invocations <- inv; return nil }
	require.NoError(t, svc.RegisterCommand(SlackCommandHandler{Subcommand: "alerts", Description: "Open alerts", Handle: handle}))
	require.Error(t, svc.RegisterCommand(SlackCommandHandler{Subcommand: "ALERTS", Handle: handle}))

	org, otherOrg := uuid.NewString(), uuid.NewString()
	add := func(org, slug, team, app string, scopes []string) *models.WorkflowIntegration {
		m := models.NewSlack(org, slug, nil, models.SlackInstallation{TeamID: team, SlackAppID: app, BotScopes: scopes, SlashCommandsEnabled: true})
		require.NoError(t, st.Create(t.Context(), m))
		return m
	}
	first := add(org, "first", "T1", "A1", slackCommandScopes())
	_ = add(org, "second", "T1", "A2", slackCommandScopes())
	other := add(otherOrg, "other", "T1", "A1", slackCommandScopes())
	_ = add(org, "old", "T2", "A1", nil)
	body := url.Values{"command": {"/infisical"}, "text": {"ALERTS extra"}, "team_id": {"T1"}, "user_id": {"U1"}, "trigger_id": {"trigger"}, "api_app_id": {"A1"}}
	response, err := svc.AcknowledgeCommand(t.Context(), body.Encode())
	require.NoError(t, err)
	require.Nil(t, response)
	select {
	case got := <-invocations:
		require.Equal(t, "U1", got.SlackUserID)
		require.Equal(t, "trigger", got.TriggerID)
		require.ElementsMatch(t, []SlackCommandIntegration{{org, first.ID()}, {otherOrg, other.ID()}}, got.Integrations)
	case <-time.After(time.Second):
		t.Fatal("command handler did not run")
	}
	for _, input := range []string{"help", "", "unknown"} {
		body.Set("text", input)
		response, err := svc.AcknowledgeCommand(t.Context(), body.Encode())
		require.NoError(t, err)
		require.Equal(t, "*Infisical commands*\n• `/infisical alerts`: Open alerts", response.Text)
	}
	body.Set("text", "alerts")
	for _, tc := range []struct{ team, app, want string }{
		{"unknown", "A1", "isn't turned on for this Slack workspace"},
		{"T1", "unknown", "isn't turned on for this Slack workspace"},
		{"T2", "A1", "needs the Slack integration to be reconnected"},
	} {
		body.Set("team_id", tc.team)
		body.Set("api_app_id", tc.app)
		response, err := svc.AcknowledgeCommand(t.Context(), body.Encode())
		require.NoError(t, err)
		require.Contains(t, response.Text, tc.want)
	}
	config.commands = false
	response, err = svc.AcknowledgeCommand(t.Context(), body.Encode())
	require.NoError(t, err)
	require.Contains(t, response.Text, "isn't turned on for this Infisical instance")
	response, err = svc.AcknowledgeCommand(t.Context(), "unrelated=body")
	require.NoError(t, err)
	require.Nil(t, response)
	svc.Stop()
	require.Empty(t, invocations)
}
