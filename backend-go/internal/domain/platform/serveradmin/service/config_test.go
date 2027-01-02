package service

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	icmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	icservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	useraccounttest "github.com/infisical/api/internal/domain/platform/useraccount/testing"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/microsoftteams"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeConfig struct {
	patches []*icservice.Patch
	teams   icmodels.MicrosoftTeamsAppCredentials
}

func (f *fakeConfig) UpdateConfig(_ context.Context, patch *icservice.Patch) (*icmodels.Settings, error) {
	f.patches = append(f.patches, patch)
	return &icmodels.Settings{}, nil
}

func (f *fakeConfig) GetMicrosoftTeamsCredentials(context.Context, pgtx.ReadFrom) (icmodels.MicrosoftTeamsAppCredentials, time.Time, error) {
	return f.teams, time.Time{}, nil
}

type fakeTeams struct{ initialized []microsoftteams.Credentials }

func (f *fakeTeams) ReinitializeBot(credentials microsoftteams.Credentials, _ time.Time) {
	f.initialized = append(f.initialized, credentials)
}

func newConfigFixture(t *testing.T) (*Config, *fakeConfig, *fakeTeams, *useraccounttest.FakeStore, *auth.Identity) {
	t.Helper()
	accounts := useraccounttest.NewFakeStore()
	admin, err := accounts.Create(context.Background(), usermodels.NewFirstServerAdmin("admin@example.com", "Admin", nil, "hash"))
	require.NoError(t, err)
	cfg, teams := &fakeConfig{}, &fakeTeams{}
	svc := NewConfig(&ConfigDeps{Config: cfg, Accounts: accounts, Teams: teams})
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.MustParse(admin.ID()), IsSuperAdmin: true}
	return svc, cfg, teams, accounts, actor
}

func TestConfigUpdateRefusesLoginMethodsThatLockTheAdminOut(t *testing.T) {
	svc, cfg, _, _, actor := newConfigFixture(t)

	_, err := svc.Update(context.Background(), actor, &icservice.Patch{EnabledLoginMethods: []icmodels.LoginMethod{icmodels.LoginMethodGoogle}})

	var appErr *errutil.Error
	require.ErrorAs(t, err, &appErr)
	assert.Equal(t, ErrorAuthMethodLockout, appErr.Name)
	assert.Equal(t, "You must configure at least one auth method to prevent account lockout", appErr.Message)
	assert.Empty(t, cfg.patches)
}

func TestConfigUpdateAllowsAMethodTheAdminSignsInWith(t *testing.T) {
	svc, cfg, _, accounts, actor := newConfigFixture(t)
	accounts.SeedAlias(actor.ActorID.String(), "oidc")

	for _, methods := range [][]icmodels.LoginMethod{
		{icmodels.LoginMethodEmail},
		{icmodels.LoginMethodGoogle, icmodels.LoginMethodOIDC},
	} {
		_, err := svc.Update(context.Background(), actor, &icservice.Patch{EnabledLoginMethods: methods})
		require.NoError(t, err)
	}
	assert.Len(t, cfg.patches, 2)
}

func TestConfigUpdateSkipsLockoutCheckForMachineIdentities(t *testing.T) {
	svc, cfg, _, _, _ := newConfigFixture(t)
	identity := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), IsSuperAdmin: true}

	_, err := svc.Update(context.Background(), identity, &icservice.Patch{EnabledLoginMethods: []icmodels.LoginMethod{icmodels.LoginMethodSAML}})

	require.NoError(t, err)
	assert.Len(t, cfg.patches, 1)
}

func TestConfigUpdateReinitializesTeamsBotOnceCredentialsAreComplete(t *testing.T) {
	svc, cfg, teams, _, actor := newConfigFixture(t)
	appID := "app"
	cfg.teams = icmodels.MicrosoftTeamsAppCredentials{AppID: "app", ClientSecret: "secret", BotID: "bot"}

	_, err := svc.Update(context.Background(), actor, &icservice.Patch{MicrosoftTeams: icmodels.MicrosoftTeamsCredentialsChange{AppID: &appID}})

	require.NoError(t, err)
	assert.Equal(t, []microsoftteams.Credentials{{AppID: "app", ClientSecret: "secret", BotID: "bot"}}, teams.initialized)
}
