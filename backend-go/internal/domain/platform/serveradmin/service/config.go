package service

import (
	"context"
	"slices"
	"time"

	icmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	icservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/microsoftteams"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type ConfigStore interface {
	UpdateConfig(ctx context.Context, patch *icservice.Patch) (*icmodels.Settings, error)
	GetMicrosoftTeamsCredentials(ctx context.Context, from pgtx.ReadFrom) (icmodels.MicrosoftTeamsAppCredentials, time.Time, error)
}

type AdminAccounts interface {
	FindByID(ctx context.Context, userID string, from pgtx.ReadFrom) (*usermodels.User, error)
	HasAlias(ctx context.Context, userID, aliasType string) (bool, error)
}

type TeamsBot interface {
	ReinitializeBot(credentials microsoftteams.Credentials, updated time.Time)
}

type ConfigDeps struct {
	Config   ConfigStore
	Accounts AdminAccounts
	Teams    TeamsBot
}

// Config changes the instance configuration on behalf of a server admin.
type Config struct{ deps *ConfigDeps }

func NewConfig(deps *ConfigDeps) *Config { return &Config{deps: deps} }

// loginMethodAuthMethods maps a login method to the account auth methods it signs in with. SAML and
// OIDC are not stored on the account, so the user's aliases decide those.
var loginMethodAuthMethods = map[icmodels.LoginMethod][]usermodels.AuthMethod{
	icmodels.LoginMethodEmail:  {usermodels.AuthMethodEmail},
	icmodels.LoginMethodGoogle: {usermodels.AuthMethodGoogle},
	icmodels.LoginMethodGitLab: {usermodels.AuthMethodGitLab},
	icmodels.LoginMethodGitHub: {usermodels.AuthMethodGitHub},
	icmodels.LoginMethodLDAP:   {usermodels.AuthMethodLDAP},
}

func (s *Config) Update(ctx context.Context, actor *auth.Identity, patch *icservice.Patch) (*icmodels.Settings, error) {
	if patch.EnabledLoginMethods != nil && actor.Actor == auth.ActorTypeUser {
		if err := s.assertNoLockout(ctx, actor.ActorID.String(), patch.EnabledLoginMethods); err != nil {
			return nil, err
		}
	}
	settings, err := s.deps.Config.UpdateConfig(ctx, patch)
	if err != nil {
		return nil, err
	}
	teams := patch.MicrosoftTeams
	if isSet(teams.AppID) || isSet(teams.ClientSecret) || isSet(teams.BotID) {
		// Read from the primary: the replica may not have the credentials just written.
		creds, updated, err := s.deps.Config.GetMicrosoftTeamsCredentials(ctx, pgtx.Primary)
		if err != nil {
			return nil, err
		}
		if creds.IsComplete() {
			s.deps.Teams.ReinitializeBot(microsoftteams.Credentials{
				AppID: creds.AppID, ClientSecret: creds.ClientSecret, BotID: creds.BotID,
			}, updated)
		}
	}
	return settings, nil
}

// assertNoLockout refuses login methods that would leave the calling admin no way to sign in. A machine
// identity admin signs in with none of these methods, so it is never checked.
func (s *Config) assertNoLockout(ctx context.Context, userID string, methods []icmodels.LoginMethod) error {
	user, err := s.deps.Accounts.FindByID(ctx, userID, pgtx.Replica)
	if err != nil {
		return err
	}
	if user == nil {
		return nil
	}
	for _, method := range methods {
		for _, authMethod := range loginMethodAuthMethods[method] {
			if user.HasAuthMethod(authMethod) {
				return nil
			}
		}
	}
	for _, sso := range []icmodels.LoginMethod{icmodels.LoginMethodSAML, icmodels.LoginMethodOIDC} {
		hasAlias, err := s.deps.Accounts.HasAlias(ctx, userID, string(sso))
		if err != nil {
			return err
		}
		if hasAlias && slices.Contains(methods, sso) {
			return nil
		}
	}
	return errutil.BadRequest("You must configure at least one auth method to prevent account lockout").
		WithName(ErrorAuthMethodLockout)
}

func isSet(value *string) bool { return value != nil && *value != "" }
