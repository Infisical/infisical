package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/slack"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	workflowtest "github.com/infisical/api/internal/domain/platform/workflowintegration/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const slackTestSite = "https://app.example.com"

type fakeSlackConfig struct {
	credentials slack.Credentials
	commands    bool
}

func (f *fakeSlackConfig) SlackCredentials(context.Context) (slack.Credentials, error) {
	return f.credentials, nil
}

func (f *fakeSlackConfig) SlackCommandsEnabled(context.Context) (bool, error) { return f.commands, nil }

type fakeSlackAPI struct {
	credentials  slack.Credentials
	options      slack.InstallOptions
	install      slack.Installation
	channelToken string
}

func (f *fakeSlackAPI) GenerateInstallURL(credentials slack.Credentials, options slack.InstallOptions) (string, error) {
	f.credentials, f.options = credentials, options
	return "https://slack.example.com/install", nil
}

func (f *fakeSlackAPI) ExchangeInstall(context.Context, slack.Credentials, string, string) (slack.Installation, error) {
	return f.install, nil
}

func (f *fakeSlackAPI) ListChannels(_ context.Context, token string) ([]slack.Channel, error) {
	f.channelToken = token
	return []slack.Channel{{ID: "C1", Name: "alerts", IsArchived: true}}, nil
}

type slackTestCipher string

func (c slackTestCipher) Encrypt(token []byte) ([]byte, error) {
	return append([]byte(c), token...), nil
}

func (c slackTestCipher) Decrypt(ciphertext []byte) ([]byte, error) {
	if len(ciphertext) < len(c) || string(ciphertext[:len(c)]) != string(c) {
		return nil, errutil.BadRequest("Wrong org key")
	}
	return ciphertext[len(c):], nil
}

type slackTestKeys struct{}

func (slackTestKeys) OrgTokenCipher(_ context.Context, org string) (OrgTokenCipher, error) {
	return slackTestCipher(org + ":"), nil
}

type slackTestLimits struct{ limits license.ResourceLimits }

func (l *slackTestLimits) GetResourceLimits(context.Context, string) license.ResourceLimits {
	return l.limits
}

type slackTestPermission struct {
	actions []SettingsAction
	allowed SettingsAction
}

func (p *slackTestPermission) AssertSettings(_ context.Context, actor *auth.Identity, action SettingsAction, org string) error {
	p.actions = append(p.actions, action)
	if (org != "" && org != actor.OrgID.String()) || (p.allowed != "" && p.allowed != action) {
		return errutil.PermissionDenied(string(action), "settings", nil)
	}
	return nil
}

type countingSlackStore struct {
	*workflowtest.Fake
	counts []pgtx.ReadFrom
}

func (s *countingSlackStore) CountInOrgTreeOf(ctx context.Context, id string, source pgtx.ReadFrom) (int, error) {
	s.counts = append(s.counts, source)
	return s.Fake.CountInOrgTreeOf(ctx, id, source)
}

type slackFixture struct {
	service    *SlackIntegration
	actor      *auth.Identity
	store      *countingSlackStore
	api        *fakeSlackAPI
	config     *fakeSlackConfig
	permission *slackTestPermission
	limits     *slackTestLimits
}

func newSlackFixture() *slackFixture {
	fake := &countingSlackStore{Fake: workflowtest.NewFake()}
	f := &slackFixture{
		actor: &auth.Identity{OrgID: uuid.New()}, store: fake, api: &fakeSlackAPI{},
		config:     &fakeSlackConfig{credentials: slack.Credentials{ClientID: "app", ClientSecret: "test secret"}},
		permission: &slackTestPermission{}, limits: &slackTestLimits{},
	}
	f.service = NewSlackIntegration(slog.New(slog.DiscardHandler), &SlackDeps{
		Store: fake, Tx: pgtx.NewInMemoryRunner[store.Store](fake, fake.Snapshot), Permission: f.permission,
		Config: f.config, Keys: slackTestKeys{}, Client: f.api, Limits: f.limits, SiteURL: slackTestSite,
	})
	return f
}

func (f *slackFixture) seedSlack(t *testing.T, org, slug string, scopes []string) *models.WorkflowIntegration {
	t.Helper()
	token, err := slackTestCipher(org + ":").Encrypt([]byte("old token"))
	require.NoError(t, err)
	integration := models.NewSlack(org, slug, nil, models.SlackInstallation{TeamID: "T1", BotScopes: scopes, EncryptedBotAccessToken: token})
	require.NoError(t, f.store.Create(t.Context(), integration))
	return integration
}

func callback(t *testing.T, f *slackFixture, metadata installMetadata, install slack.Installation) string {
	t.Helper()
	raw, err := json.Marshal(metadata)
	require.NoError(t, err)
	install.Metadata = string(raw)
	f.api.install = install
	redirect, err := f.service.HandleOAuthCallback(t.Context(), "code", "state", "")
	require.NoError(t, err)
	return redirect
}

func TestIsReturnPathInOrg_OnlyKeepsPathsInTheOrganization(t *testing.T) {
	for _, path := range []string{
		"/organizations/org-2/pam/accounts", "/organizations/org-1",
		"https://evil.example.com/organizations/org-1/", "//evil.example.com/organizations/org-1/", "",
	} {
		require.False(t, isReturnPathInOrg("org-1", path), "return path %q", path)
	}
	require.True(t, isReturnPathInOrg("org-1", "/organizations/org-1/pam/accounts?tab=approvals"))
}

func TestSlackInstallURL_MetadataPermissionAndScopeGating(t *testing.T) {
	dm := append(append([]string{}, models.SlackChannelBotScopes...), models.SlackDirectMessageBotScopes...)
	commands := append(append([]string{}, dm...), models.SlackCommandBotScopes...)
	for _, tc := range []struct {
		name, signingSecret string
		commands            bool
		scopes              []string
	}{
		{"channel scopes", "", true, models.SlackChannelBotScopes},
		{"DM scopes", "signing", false, dm},
		{"slash command scopes", "signing", true, commands},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSlackFixture()
			f.config.credentials.SigningSecret, f.config.commands = tc.signingSecret, tc.commands
			f.permission.allowed = SettingsCreate
			result, err := f.service.GetInstallURL(t.Context(), f.actor, "alerts", new("Alert channel"))
			require.NoError(t, err)
			require.NotEmpty(t, result)
			require.Equal(t, f.config.credentials, f.api.credentials)
			require.Equal(t, slackTestSite+"/api/v1/workflow-integrations/slack/oauth_redirect", f.api.options.RedirectURI)
			require.Equal(t, tc.scopes, f.api.options.Scopes)
			raw, err := json.Marshal(installMetadata{OrgID: f.actor.OrgID.String(), Slug: "alerts", Description: new("Alert channel")})
			require.NoError(t, err)
			require.JSONEq(t, string(raw), f.api.options.Metadata)
			require.Empty(t, f.store.counts)
		})
	}
	f := newSlackFixture()
	f.permission.allowed = SettingsRead
	_, err := f.service.GetInstallURL(t.Context(), f.actor, "alerts", nil)
	require.Error(t, err)
	require.Equal(t, []SettingsAction{SettingsCreate}, f.permission.actions)
	require.Empty(t, f.api.options.Metadata)
	for _, cloud := range []bool{false, true} {
		f = newSlackFixture()
		f.config.credentials = slack.Credentials{}
		f.service.deps.IsCloud = cloud
		_, err = f.service.GetInstallURL(t.Context(), f.actor, "alerts", nil)
		want := "Invalid Slack configuration. Contact your instance admin to setup Slack integration in the Admin settings. Your configuration is missing Slack client ID and secret."
		if cloud {
			want = "Invalid Slack configuration. Please contact the Infisical team."
		}
		var apiErr *errutil.Error
		require.ErrorAs(t, err, &apiErr)
		require.Equal(t, want, apiErr.Message)
	}
}

func TestSlackOAuthCallback_CreatesAndReinstallsWithScopedToken(t *testing.T) {
	f := newSlackFixture()
	org := uuid.NewString()
	install := slack.Installation{TeamID: "T1", BotAccessToken: "initial test token", BotScopes: []string{"chat:write"}}
	settings := slackTestSite + "/organizations/" + org + "/settings?selectedTab=workflow-integrations"
	require.Equal(t, settings, callback(t, f, installMetadata{OrgID: org, Slug: "alerts", Description: new("Alert channel")}, install))
	list, err := f.store.ListByOrg(t.Context(), org, store.Filter{})
	require.NoError(t, err)
	require.Len(t, list, 1)
	created := list[0]
	require.True(t, created.IsInstalled())
	require.Equal(t, "Alert channel", *created.Description())
	installation, err := created.SlackInstallation()
	require.NoError(t, err)
	require.Equal(t, install.TeamID, installation.TeamID)
	require.Equal(t, install.BotScopes, installation.BotScopes)
	token, err := slackTestCipher(org + ":").Decrypt(installation.EncryptedBotAccessToken)
	require.NoError(t, err)
	require.Equal(t, install.BotAccessToken, string(token))
	install.BotAccessToken, install.BotScopes = "replacement test token", []string{"im:write"}
	returnTo := "/organizations/" + org + "/pam/accounts"
	require.Equal(t, slackTestSite+returnTo, callback(t, f, installMetadata{OrgID: org, ID: created.ID(), ReturnTo: returnTo}, install))
	list, err = f.store.ListByOrg(t.Context(), org, store.Filter{})
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.Equal(t, created.ID(), list[0].ID())
	require.Equal(t, "alerts", list[0].Slug())
	installation, err = list[0].SlackInstallation()
	require.NoError(t, err)
	require.Equal(t, install.BotScopes, installation.BotScopes)
	token, err = slackTestCipher(org + ":").Decrypt(installation.EncryptedBotAccessToken)
	require.NoError(t, err)
	require.Equal(t, install.BotAccessToken, string(token))
	require.Equal(t, settings, callback(t, f, installMetadata{OrgID: org, ID: created.ID(), ReturnTo: "/organizations/other/settings"}, install))
}

func TestSlackOAuthCallback_RejectsInvalidInstallWithoutChangingState(t *testing.T) {
	f := newSlackFixture()
	org := f.actor.OrgID.String()
	theirs := f.seedSlack(t, uuid.NewString(), "other-slack", nil)
	teams := models.NewMicrosoftTeams(org, "teams", nil, "tenant")
	require.NoError(t, f.store.Create(t.Context(), teams))
	require.Equal(t, slackTestSite, callback(t, f, installMetadata{OrgID: org, Slug: "enterprise"}, slack.Installation{IsEnterpriseInstall: true}))
	for _, integration := range []*models.WorkflowIntegration{theirs, teams} {
		require.Equal(t, slackTestSite, callback(t, f, installMetadata{OrgID: org, ID: integration.ID()}, slack.Installation{TeamID: "T2"}))
		got, err := f.store.FindByID(t.Context(), integration.ID(), pgtx.Replica)
		require.NoError(t, err)
		require.Equal(t, integration.Record(), got.Record())
	}
	got, err := f.store.ListByOrg(t.Context(), org, store.Filter{Provider: models.ProviderSlack})
	require.NoError(t, err)
	require.Empty(t, got)
}

func TestSlackInstallLimit_CountsBothProvidersAcrossOrgTree(t *testing.T) {
	f := newSlackFixture()
	org, child := f.actor.OrgID.String(), uuid.NewString()
	f.store.SetRootOrg(child, org)
	plan, err := license.RestorePlan(map[string]any{string(license.LimitPlatformWorkflowIntegrationsPerOrg): 2})
	require.NoError(t, err)
	f.limits.limits = license.ResourceLimitsFromPlan(plan)
	require.NoError(t, f.store.Create(t.Context(), models.NewMicrosoftTeams(child, "teams", nil, "tenant")))
	_, err = f.service.GetInstallURL(t.Context(), f.actor, "alerts", nil)
	require.NoError(t, err)
	require.Equal(t, []pgtx.ReadFrom{pgtx.Primary}, f.store.counts)
	existing := f.seedSlack(t, org, "existing", nil)
	_, err = f.service.GetInstallURL(t.Context(), f.actor, "alerts", nil)
	var appErr *errutil.Error
	require.ErrorAs(t, err, &appErr)
	require.Equal(t, "ResourceLimitExceeded", appErr.Name)
	require.Equal(t, license.ResourceLimitDetails{Limit: license.ResourceWorkflowIntegrationsPerOrg, Max: 2, Used: 2, Adding: 1}, appErr.Details)
	install := slack.Installation{TeamID: "T1"}
	settings := slackTestSite + "/organizations/" + org + "/settings?selectedTab=workflow-integrations"
	require.Equal(t, settings, callback(t, f, installMetadata{OrgID: org, Slug: "consent-in-flight"}, install))
	require.Equal(t, slackTestSite, callback(t, f, installMetadata{OrgID: org, Slug: "blocked"}, install))
	require.Equal(t, settings, callback(t, f, installMetadata{OrgID: org, ID: existing.ID()}, install))
	count, err := f.store.CountInOrgTreeOf(t.Context(), org, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, 3, count)
}

func TestSlackReinstallURL_CarriesIDAndOnlySafeReturnPath(t *testing.T) {
	f := newSlackFixture()
	org := f.actor.OrgID.String()
	sl := f.seedSlack(t, org, "alerts", nil)
	valid := "/organizations/" + org + "/pam"
	for _, path := range []string{valid, "/organizations/other/pam", ""} {
		_, integration, err := f.service.GetReinstallURL(t.Context(), f.actor, sl.ID(), path)
		require.NoError(t, err)
		require.Equal(t, sl.ID(), integration.ID())
		var got installMetadata
		require.NoError(t, json.Unmarshal([]byte(f.api.options.Metadata), &got))
		require.Equal(t, org, got.OrgID)
		require.Equal(t, sl.ID(), got.ID)
		if path == valid {
			require.Equal(t, valid, got.ReturnTo)
		} else {
			require.Empty(t, got.ReturnTo)
		}
	}
	f.permission.allowed = SettingsRead
	_, _, err := f.service.GetReinstallURL(t.Context(), f.actor, sl.ID(), valid)
	require.Error(t, err)
}

func TestSlackCRUD_LookupPrecedesExactSettingsPermission(t *testing.T) {
	for _, method := range []struct {
		name   string
		action SettingsAction
		call   func(*SlackIntegration, context.Context, *auth.Identity, string) error
	}{
		{"get", SettingsRead, func(s *SlackIntegration, ctx context.Context, a *auth.Identity, id string) error {
			_, e := s.GetByID(ctx, a, id)
			return e
		}},
		{"read", SettingsRead, func(s *SlackIntegration, ctx context.Context, a *auth.Identity, id string) error {
			_, e := s.AssertCanRead(ctx, a, id)
			return e
		}},
		{"channels", SettingsRead, func(s *SlackIntegration, ctx context.Context, a *auth.Identity, id string) error {
			_, e := s.ListChannels(ctx, a, id)
			return e
		}},
		{"update", SettingsEdit, func(s *SlackIntegration, ctx context.Context, a *auth.Identity, id string) error {
			_, e := s.Update(ctx, a, id, SlackUpdate{Slug: new("renamed")})
			return e
		}},
		{"delete", SettingsDelete, func(s *SlackIntegration, ctx context.Context, a *auth.Identity, id string) error {
			_, e := s.Delete(ctx, a, id)
			return e
		}},
	} {
		t.Run(method.name, func(t *testing.T) {
			f := newSlackFixture()
			org := f.actor.OrgID.String()
			own := f.seedSlack(t, org, "own", nil)
			other := f.seedSlack(t, uuid.NewString(), "other", nil)
			teams := models.NewMicrosoftTeams(org, "teams", nil, "tenant")
			require.NoError(t, f.store.Create(t.Context(), teams))
			f.permission.allowed = "none"
			for _, id := range []string{uuid.NewString(), teams.ID()} {
				err := method.call(f.service, t.Context(), f.actor, id)
				want := "Slack integration with ID " + id + " not found"
				if method.name == "get" {
					want = "Slack integration not found."
				}
				var appErr *errutil.Error
				require.ErrorAs(t, err, &appErr)
				require.Equal(t, want, appErr.Message)
				require.Equal(t, 404, appErr.Status)
				require.Empty(t, f.permission.actions)
			}
			f.permission.allowed = method.action
			require.Error(t, method.call(f.service, t.Context(), f.actor, other.ID()))
			f.permission.allowed = "none"
			require.Error(t, method.call(f.service, t.Context(), f.actor, own.ID()))
			for _, integration := range []*models.WorkflowIntegration{own, other} {
				got, err := f.store.FindByID(t.Context(), integration.ID(), pgtx.Primary)
				require.NoError(t, err)
				require.Equal(t, integration.Record(), got.Record())
			}
			f.permission.allowed = method.action
			require.NoError(t, method.call(f.service, t.Context(), f.actor, own.ID()))
			require.Equal(t, []SettingsAction{method.action, method.action, method.action}, f.permission.actions)
		})
	}
}

func TestSlackCRUD_ListChannelsRenameAndDelete(t *testing.T) {
	f := newSlackFixture()
	org := f.actor.OrgID.String()
	sl := f.seedSlack(t, org, "alerts", nil)
	f.seedSlack(t, uuid.NewString(), "other", nil)
	require.NoError(t, f.store.Create(t.Context(), models.NewMicrosoftTeams(org, "teams", nil, "tenant")))
	f.permission.allowed = SettingsRead
	_, err := f.service.List(t.Context(), f.actor)
	require.Error(t, err)
	f.permission.allowed = SettingsCreate
	list, err := f.service.List(t.Context(), f.actor)
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.Equal(t, sl.ID(), list[0].ID())
	f.permission.allowed = SettingsRead
	channels, err := f.service.ListChannels(t.Context(), f.actor, sl.ID())
	require.NoError(t, err)
	require.Equal(t, []slack.Channel{{ID: "C1", Name: "alerts", IsArchived: true}}, channels)
	require.Equal(t, "old token", f.api.channelToken)
	f.permission.allowed = SettingsEdit
	updated, err := f.service.Update(t.Context(), f.actor, sl.ID(), SlackUpdate{Description: new("description")})
	require.NoError(t, err)
	require.Equal(t, "alerts", updated.Slug())
	require.Equal(t, "description", *updated.Description())
	f.permission.allowed = SettingsDelete
	deleted, err := f.service.Delete(t.Context(), f.actor, sl.ID())
	require.NoError(t, err)
	require.Equal(t, updated.Record(), deleted.Record())
	removed, err := f.store.FindByID(t.Context(), sl.ID(), pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, removed)
}

func slackCommandScopes() []string {
	return append(append([]string{}, models.SlackDirectMessageBotScopes...), models.SlackCommandBotScopes...)
}

func TestSlackSlashCommands_GatesEnablementReadinessAndRollback(t *testing.T) {
	f := newSlackFixture()
	org := f.actor.OrgID.String()
	enabled := f.seedSlack(t, org, "ready", slackCommandScopes())
	old := f.seedSlack(t, org, "old", models.SlackDirectMessageBotScopes)
	updates := SlackUpdate{SlashCommandsEnabled: new(true)}
	_, err := f.service.Update(t.Context(), f.actor, enabled.ID(), updates)
	require.ErrorContains(t, err, "aren't set up on this instance")
	f.config.credentials.SigningSecret, f.config.commands = "signing", true
	updated, err := f.service.Update(t.Context(), f.actor, enabled.ID(), updates)
	require.NoError(t, err)
	inst, err := updated.SlackInstallation()
	require.NoError(t, err)
	require.True(t, inst.SlashCommandsEnabled)
	readiness, err := f.service.SlashCommandsReadiness(t.Context(), []*models.WorkflowIntegration{updated, old})
	require.NoError(t, err)
	require.Equal(t, map[string]models.SlackReadiness{enabled.ID(): models.SlackReady, old.ID(): models.SlackNeedsReconnect}, readiness)
	updates.Slug = new("must-not-change")
	_, err = f.service.Update(t.Context(), f.actor, old.ID(), updates)
	require.ErrorContains(t, err, "Reconnect this Slack integration")
	after, err := f.store.FindByID(t.Context(), old.ID(), pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, old.Record(), after.Record())
	otherActor := &auth.Identity{OrgID: uuid.New()}
	other := f.seedSlack(t, otherActor.OrgID.String(), "other", slackCommandScopes())
	_, err = f.service.Update(t.Context(), otherActor, other.ID(), SlackUpdate{SlashCommandsEnabled: new(true)})
	require.NoError(t, err)
	f.config.commands = false
	readiness, err = f.service.SlashCommandsReadiness(t.Context(), []*models.WorkflowIntegration{updated, old})
	require.NoError(t, err)
	require.Equal(t, map[string]models.SlackReadiness{enabled.ID(): models.SlackInstanceNotConfigured, old.ID(): models.SlackInstanceNotConfigured}, readiness)
	disabled, err := f.service.Update(t.Context(), f.actor, enabled.ID(), SlackUpdate{SlashCommandsEnabled: new(false)})
	require.NoError(t, err)
	inst, err = disabled.SlackInstallation()
	require.NoError(t, err)
	require.False(t, inst.SlashCommandsEnabled)
}
