package service

import (
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/microsoftteams"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type teamsTestClient struct {
	credentials microsoftteams.Credentials
	updated     time.Time
	initialized bool
	consent     microsoftteams.TenantConsent
	appID       string
	issues      []models.MicrosoftTeamsTokenKind
	channels    []string
	issueErr    error
	onIssue     func()
}

func (c *teamsTestClient) TeamsCredentials(context.Context) (microsoftteams.Credentials, time.Time, error) {
	return c.credentials, c.updated, nil
}
func (c *teamsTestClient) IssueToken(_ context.Context, _ microsoftteams.Credentials, _ string, kind models.MicrosoftTeamsTokenKind) (microsoftteams.IssuedToken, error) {
	c.issues = append(c.issues, kind)
	if c.onIssue != nil {
		c.onIssue()
	}
	return microsoftteams.IssuedToken{AccessToken: string(kind), ExpiresAt: c.updated.Add(time.Hour)}, c.issueErr
}
func (c *teamsTestClient) FindInstalledApp(context.Context, string, string) string { return c.appID }
func (c *teamsTestClient) VerifyTenantConsent(context.Context, microsoftteams.Credentials, string, string, string) (microsoftteams.TenantConsent, error) {
	return c.consent, nil
}
func (c *teamsTestClient) ListTeamsWithChannels(context.Context, string, string) ([]microsoftteams.Team, error) {
	return []microsoftteams.Team{}, nil
}
func (c *teamsTestClient) Initialize(microsoftteams.Credentials) { c.initialized = true }
func (c *teamsTestClient) IsInitialized() bool                   { return c.initialized }
func (c *teamsTestClient) Process(ctx context.Context, _ string, activity microsoftteams.Activity, added func(context.Context, string) error) error {
	return added(ctx, activity.Conversation.TenantID)
}
func (c *teamsTestClient) SendChannelCard(_ context.Context, token, _, channel string, _ map[string]any) *models.ChatPostRefusal {
	c.channels = append(c.channels, token+":"+channel)
	if channel == "limited" {
		return &models.ChatPostRefusal{Failure: models.ChatPostRateLimited, ProviderError: "429"}
	}
	return nil
}

func newTeamsFixture() (*MicrosoftTeams, *slackFixture, *teamsTestClient) {
	f := newSlackFixture()
	c := &teamsTestClient{credentials: microsoftteams.Credentials{AppID: "app", BotID: "bot", ClientSecret: "secret"}, updated: time.Now(), consent: microsoftteams.TenantConsent{Verified: true}}
	s := NewMicrosoftTeams(slog.New(slog.DiscardHandler), &TeamsDeps{
		Store: f.store, Tx: pgtx.NewInMemoryRunner[store.Store](f.store, f.store.Snapshot), Permission: f.permission,
		Keys: slackTestKeys{}, Config: c, Tokens: c, Catalog: c, Cards: c, Bot: c, Limits: f.limits, Now: func() time.Time { return c.updated },
	})
	return s, f, c
}

func TestTeamsManagementAndBotCallback(t *testing.T) {
	s, f, c := newTeamsFixture()
	ctx := t.Context()
	id, err := s.GetClientID(ctx, f.actor)
	require.NoError(t, err)
	require.Equal(t, "app", id)
	input := CompleteTeamsInput{TenantID: "tenant", Slug: "teams", Code: "code"}
	c.consent = microsoftteams.TenantConsent{Reason: "consent-required"}
	_, err = s.Complete(ctx, f.actor, input)
	require.ErrorContains(t, err, "granted admin consent")
	require.Empty(t, c.issues)
	items, err := s.List(ctx, f.actor)
	require.NoError(t, err)
	require.Empty(t, items)
	c.consent.Verified = true
	item, err := s.Complete(ctx, f.actor, input)
	require.NoError(t, err)
	require.Equal(t, models.StatusPending, item.Status())
	f.permission.allowed = SettingsEdit
	_, err = s.GetByID(ctx, f.actor, "missing")
	require.ErrorContains(t, err, "not found")
	_, err = s.GetByID(ctx, f.actor, item.ID())
	require.Error(t, err)
	f.permission.allowed = ""
	require.NoError(t, s.SyncBotWithConfig(ctx))
	require.True(t, c.initialized)
	activity := microsoftteams.Activity{}
	activity.Conversation.TenantID = input.TenantID
	require.NoError(t, s.HandleBotMessage(ctx, "Bearer test", activity))
	items, err = s.List(ctx, f.actor)
	require.NoError(t, err)
	require.Len(t, items, 1)
	renamed, err := s.Update(ctx, f.actor, item.ID(), new("renamed"), nil)
	require.NoError(t, err)
	require.Equal(t, "renamed", renamed.Slug())
	_, err = s.CheckInstallationStatus(ctx, f.actor, item.ID())
	require.ErrorContains(t, err, botNotInstalled)
	current, err := s.GetByID(ctx, f.actor, item.ID())
	require.NoError(t, err)
	require.Equal(t, models.StatusPending, current.Status())
	c.appID = "installed"
	checked, err := s.CheckInstallationStatus(ctx, f.actor, item.ID())
	require.NoError(t, err)
	require.Equal(t, models.StatusInstalled, checked.Status())
	_, teams, err := s.GetTeams(ctx, f.actor, item.ID())
	require.NoError(t, err)
	require.Equal(t, []microsoftteams.Team{}, teams)
	_, err = s.Delete(ctx, f.actor, item.ID())
	require.NoError(t, err)
	_, err = s.GetByID(ctx, f.actor, item.ID())
	require.ErrorContains(t, err, "not found")
}

func TestChatDeliveryTeamsTokenRefreshAndFailures(t *testing.T) {
	s, f, c := newTeamsFixture()
	ctx := t.Context()
	org := f.actor.OrgID.String()
	item := models.NewMicrosoftTeams(org, "teams", nil, "tenant")
	require.NoError(t, f.store.Create(ctx, item))
	chat := NewChatDelivery(slog.New(slog.DiscardHandler), &ChatDeliveryDeps{Store: f.store, Teams: s})
	input := PostChatInput{IntegrationRef: IntegrationRef{OrgID: org, IntegrationID: item.ID()}, Message: models.NewMicrosoftTeamsMessage(map[string]any{"type": "AdaptiveCard"}), ChannelIDs: []string{"one", "limited", "three"}}
	_, err := chat.Post(ctx, input)
	require.ErrorContains(t, err, "needs the team")
	input.TeamID = "team"
	result, err := chat.Post(ctx, input)
	require.NoError(t, err)
	require.Contains(t, result.Channels[0].Refusal.ProviderError, "uninitialized")
	c.initialized = true
	credentials := c.credentials
	c.credentials.AppID = ""
	result, err = chat.Post(ctx, input)
	require.NoError(t, err)
	require.Contains(t, result.Channels[0].Refusal.ProviderError, "is not set")
	c.credentials = credentials
	c.issueErr = errors.New("token unavailable")
	result, err = chat.Post(ctx, input)
	require.NoError(t, err)
	require.Equal(t, "token unavailable", result.Channels[0].Refusal.ProviderError)
	require.Empty(t, c.channels)
	c.issueErr = nil
	c.onIssue = func() {
		_, err := s.Update(ctx, f.actor, item.ID(), new("renamed concurrently"), nil)
		require.NoError(t, err)
	}
	result, err = chat.Post(ctx, input)
	require.NoError(t, err)
	require.Equal(t, []string{"bot-framework:one", "bot-framework:limited", "bot-framework:three"}, c.channels)
	require.True(t, result.Channels[0].Delivered)
	require.Equal(t, models.ChatPostRateLimited, result.Channels[1].Refusal.Failure)
	current, err := s.GetByID(ctx, f.actor, item.ID())
	require.NoError(t, err)
	require.Equal(t, "renamed concurrently", current.Slug())
	installation, err := current.MicrosoftTeamsInstallation()
	require.NoError(t, err)
	require.Equal(t, []byte(org+":bot-framework"), installation.CachedToken(models.MicrosoftTeamsTokenBotFramework, c.updated))
	issued := len(c.issues)
	_, err = chat.Post(ctx, input)
	require.NoError(t, err)
	require.Len(t, c.issues, issued)
}
