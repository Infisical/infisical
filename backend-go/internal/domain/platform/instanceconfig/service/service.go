// Package service reads and changes the instance configuration.
// Spec: backend/src/domains/platform/instance-config-core/ce/services/instance-config/.
//
// Reads come from the copy pods share through the key store and fall back to Postgres. Every change
// locks the row, applies the model's intent methods, saves, and rewrites the shared copy after commit.
package service

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/domain/platform/instanceconfig/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RootKey encrypts stored credentials and env overrides with the instance root key (KMS Core).
type RootKey interface {
	EncryptWithRootKey(plaintext []byte) ([]byte, error)
	DecryptWithRootKey(ciphertext []byte) ([]byte, error)
}

// Stores are the stores a change uses inside its transaction.
type Stores struct {
	Config store.Store
}

type Deps struct {
	Tx         pgtx.Runner[Stores]
	Store      store.Store
	Cache      store.Cache
	RootKey    RootKey
	ProcessEnv models.ProcessEnv
}

type Service struct {
	logger *slog.Logger
	deps   *Deps

	// This process's resolution of the overridable env, reused until the stored overrides change.
	resolvedMu      sync.Mutex
	resolvedVersion string
	resolved        *models.OverridableEnv
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func configNotFound() error {
	return errutil.NotFound("Admin config not found").WithName("AdminConfig")
}

// EnsureCreated inserts the configuration row on first boot and drops the shared copy a previous
// deploy left.
func (s *Service) EnsureCreated(ctx context.Context, fipsEnabled bool) error {
	if err := s.deps.Store.CreateIfMissing(ctx, models.New(fipsEnabled)); err != nil {
		return err
	}
	return s.deps.Cache.Clear(ctx)
}

func (s *Service) GetSettings(ctx context.Context) (*models.Settings, error) {
	config, err := s.readConfig(ctx, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	settings := config.Settings()
	return &settings, nil
}

// GetOverridableEnv returns the env values an admin can override, resolved. Stored overrides that
// cannot be decrypted or parsed are logged and the process env is used instead.
func (s *Service) GetOverridableEnv(ctx context.Context) (*models.OverridableEnv, error) {
	config, err := s.readConfig(ctx, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	version := config.EnvOverridesVersion()

	s.resolvedMu.Lock()
	defer s.resolvedMu.Unlock()
	if s.resolved != nil && s.resolvedVersion == version {
		return s.resolved, nil
	}
	overrides, err := config.EnvOverrides(s.deps.RootKey.DecryptWithRootKey)
	if err != nil {
		s.logger.ErrorContext(ctx, "Stored env overrides cannot be applied; using the process env instead", "error", err)
		overrides = models.NoEnvOverrides()
	}
	resolved := overrides.Resolve(s.deps.ProcessEnv)
	s.resolved, s.resolvedVersion = &resolved, version
	return s.resolved, nil
}

func (s *Service) GetLoginPolicy(ctx context.Context) (models.LoginPolicy, error) {
	config, err := s.readConfig(ctx, pgtx.Replica)
	if err != nil {
		return models.LoginPolicy{}, err
	}
	return config.LoginPolicy(), nil
}

func (s *Service) GetSignUpPolicy(ctx context.Context) (models.SignUpPolicy, error) {
	config, err := s.readConfig(ctx, pgtx.Replica)
	if err != nil {
		return models.SignUpPolicy{}, err
	}
	return config.SignUpPolicy(), nil
}

func (s *Service) IsInstanceAdminIdentity(ctx context.Context, identityID string) (bool, error) {
	config, err := s.readConfig(ctx, pgtx.Replica)
	if err != nil {
		return false, err
	}
	return config.IsAdminIdentity(identityID), nil
}

// GetSlackCredentials returns the stored Slack app credentials, each falling back to the process env.
func (s *Service) GetSlackCredentials(ctx context.Context) (models.SlackAppCredentials, error) {
	config, err := s.readConfig(ctx, pgtx.Replica)
	if err != nil {
		return models.SlackAppCredentials{}, err
	}
	creds, err := config.SlackCredentials(s.deps.RootKey.DecryptWithRootKey)
	if err != nil {
		return models.SlackAppCredentials{}, errutil.InternalServer("Failed to decrypt Slack credentials").WithErrf("instanceconfig.GetSlackCredentials: %w", err)
	}
	return creds.OrEnv(models.SlackAppCredentials{
		ClientID:      strings.TrimSpace(s.deps.ProcessEnv["WORKFLOW_SLACK_CLIENT_ID"]),
		ClientSecret:  strings.TrimSpace(s.deps.ProcessEnv["WORKFLOW_SLACK_CLIENT_SECRET"]),
		SigningSecret: strings.TrimSpace(s.deps.ProcessEnv["WORKFLOW_SLACK_SIGNING_SECRET"]),
	}), nil
}

// GetMicrosoftTeamsCredentials also returns when the configuration last changed. A caller acting on
// its own change passes pgtx.Primary.
func (s *Service) GetMicrosoftTeamsCredentials(ctx context.Context, from pgtx.ReadFrom) (models.MicrosoftTeamsAppCredentials, time.Time, error) {
	config, err := s.readConfig(ctx, from)
	if err != nil {
		return models.MicrosoftTeamsAppCredentials{}, time.Time{}, err
	}
	creds, err := config.MicrosoftTeamsCredentials(s.deps.RootKey.DecryptWithRootKey)
	if err != nil {
		return creds, time.Time{}, errutil.InternalServer("Failed to decrypt Microsoft Teams credentials").WithErrf("instanceconfig.GetMicrosoftTeamsCredentials: %w", err)
	}
	return creds, config.UpdatedAt(), nil
}

// IntegrationCredentials are the stored app credentials as the admin console shows them, without env fallbacks.
type IntegrationCredentials struct {
	Slack               models.SlackAppCredentials
	MicrosoftTeams      models.MicrosoftTeamsAppCredentials
	GitHubAppConnection models.GitHubAppCredentials
}

func (s *Service) GetIntegrationCredentials(ctx context.Context) (*IntegrationCredentials, error) {
	config, err := s.readConfig(ctx, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	decrypt := s.deps.RootKey.DecryptWithRootKey
	var creds IntegrationCredentials
	if creds.Slack, err = config.SlackCredentials(decrypt); err == nil {
		if creds.MicrosoftTeams, err = config.MicrosoftTeamsCredentials(decrypt); err == nil {
			creds.GitHubAppConnection, err = config.GitHubAppCredentials(decrypt)
		}
	}
	if err != nil {
		return nil, errutil.InternalServer("Failed to decrypt integration credentials").WithErrf("instanceconfig.GetIntegrationCredentials: %w", err)
	}
	return &creds, nil
}

func (s *Service) GetEnvOverridesOrganized(ctx context.Context) (models.OrganizedEnvOverrides, error) {
	config, err := s.readConfig(ctx, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	overrides, err := config.EnvOverrides(s.deps.RootKey.DecryptWithRootKey)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read env overrides").WithErrf("instanceconfig.GetEnvOverridesOrganized: %w", err)
	}
	return overrides.Organize(s.deps.ProcessEnv), nil
}

// Patch is what an instance admin submitted. A nil field was not submitted and keeps what is stored.
type Patch struct {
	AllowSignUp              *bool
	AllowedSignUpDomain      *string
	ClearAllowedSignUpDomain bool
	TrustLdapEmails          *bool
	OnboardingCompleted      *bool
	DefaultAuthOrgID         *string
	ClearDefaultAuthOrg      bool
	EnabledLoginMethods      []models.LoginMethod
	AuthConsentContent       *string
	PageFrameContent         *string
	AllowedStorageHostnames  []string
	SlackCommandsEnabled     *bool
	Slack                    models.SlackCredentialsChange
	MicrosoftTeams           models.MicrosoftTeamsCredentialsChange
	GitHubApp                models.GitHubAppCredentialsChange
	EnvOverrides             map[string]string
}

func (p *Patch) isEmpty() bool {
	return p.AllowSignUp == nil && p.AllowedSignUpDomain == nil && !p.ClearAllowedSignUpDomain &&
		p.TrustLdapEmails == nil && p.OnboardingCompleted == nil && p.DefaultAuthOrgID == nil && !p.ClearDefaultAuthOrg &&
		p.EnabledLoginMethods == nil && p.AuthConsentContent == nil && p.PageFrameContent == nil &&
		p.AllowedStorageHostnames == nil && p.SlackCommandsEnabled == nil &&
		p.Slack == (models.SlackCredentialsChange{}) && p.MicrosoftTeams == (models.MicrosoftTeamsCredentialsChange{}) &&
		p.GitHubApp == (models.GitHubAppCredentialsChange{}) && p.EnvOverrides == nil
}

func (s *Service) UpdateConfig(ctx context.Context, patch *Patch) (*models.Settings, error) {
	if patch.isEmpty() {
		return nil, errutil.BadRequest("No recognized instance configuration fields were provided. Settings that have been removed are no longer accepted.")
	}
	if patch.SlackCommandsEnabled != nil && *patch.SlackCommandsEnabled {
		signingSecret := ""
		if patch.Slack.SigningSecret != nil {
			signingSecret = *patch.Slack.SigningSecret
		} else {
			creds, err := s.GetSlackCredentials(ctx)
			if err != nil {
				return nil, err
			}
			signingSecret = creds.SigningSecret
		}
		if signingSecret == "" {
			return nil, errutil.BadRequest("Add the Slack app's signing secret before turning on the /infisical slash command.")
		}
	}
	var overrides *models.EnvOverrides
	if patch.EnvOverrides != nil {
		created, err := models.NewEnvOverrides(patch.EnvOverrides)
		if err != nil {
			return nil, err
		}
		overrides = &created
	}
	encrypt := s.deps.RootKey.EncryptWithRootKey

	updated, err := s.change(ctx, func(config *models.InstanceConfig) error {
		config.ChangeSignUpPolicy(models.SignUpPolicyChange{
			AllowSignUp: patch.AllowSignUp, AllowedSignUpDomain: patch.AllowedSignUpDomain,
			ClearAllowedDomain: patch.ClearAllowedSignUpDomain,
		})
		if patch.TrustLdapEmails != nil {
			config.ChangeTrustLdapEmails(*patch.TrustLdapEmails)
		}
		if patch.EnabledLoginMethods != nil {
			if err := config.ChangeLoginMethods(patch.EnabledLoginMethods); err != nil {
				return err
			}
		}
		if patch.ClearDefaultAuthOrg {
			config.ChangeDefaultAuthOrg(nil)
		} else if patch.DefaultAuthOrgID != nil {
			config.ChangeDefaultAuthOrg(patch.DefaultAuthOrgID)
		}
		config.ChangeBranding(patch.AuthConsentContent, patch.PageFrameContent)
		if patch.AllowedStorageHostnames != nil {
			config.ChangeAllowedStorageHostnames(patch.AllowedStorageHostnames)
		}
		if patch.OnboardingCompleted != nil {
			config.ChangeOnboardingStatus(*patch.OnboardingCompleted)
		}
		if err := config.ChangeSlackCredentials(patch.Slack, encrypt); err != nil {
			return err
		}
		if patch.SlackCommandsEnabled != nil {
			config.ChangeSlackCommandsEnabled(*patch.SlackCommandsEnabled)
		}
		if err := config.ChangeMicrosoftTeamsCredentials(patch.MicrosoftTeams, encrypt); err != nil {
			return err
		}
		if err := config.ChangeGitHubAppCredentials(patch.GitHubApp, encrypt); err != nil {
			return err
		}
		if overrides != nil {
			return config.ReplaceEnvOverrides(*overrides, encrypt)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	settings := updated.Settings()
	return &settings, nil
}

func (s *Service) RevokeAdminIdentity(ctx context.Context, identityID string) error {
	_, err := s.change(ctx, func(config *models.InstanceConfig) error { return config.RevokeAdminIdentity(identityID) })
	return err
}

// ClaimSetup locks the configuration inside the caller's transaction and refuses an instance that is
// already set up, so a concurrent setup waits and is refused before it creates anything.
func (s *Service) ClaimSetup(ctx context.Context, tx *pgtx.Tx) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		config, err := st.Config.FindForUpdate(ctx)
		if err != nil {
			return err
		}
		if config == nil {
			return configNotFound()
		}
		return config.AssertNotSetUp()
	})
}

// CompleteSetup marks the instance set up inside the caller's transaction. A joined transaction cannot
// run after-commit work, so the caller calls RefreshSharedCopy after its commit.
func (s *Service) CompleteSetup(ctx context.Context, tx *pgtx.Tx, closeSignUp bool, adminIdentityID string) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		config, err := st.Config.FindForUpdate(ctx)
		if err != nil {
			return err
		}
		if config == nil {
			return configNotFound()
		}
		if err := config.CompleteSetup(closeSignUp); err != nil {
			return err
		}
		if adminIdentityID != "" {
			config.GrantAdminIdentity(adminIdentityID)
		}
		return st.Config.Save(ctx, config)
	})
}

func (s *Service) RefreshSharedCopy(ctx context.Context) error {
	config, err := s.readConfig(ctx, pgtx.Primary)
	if err != nil {
		return err
	}
	return s.deps.Cache.Set(ctx, config)
}

func (s *Service) change(ctx context.Context, apply func(*models.InstanceConfig) error) (*models.InstanceConfig, error) {
	var saved *models.InstanceConfig
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		config, err := st.Config.FindForUpdate(ctx)
		if err != nil {
			return err
		}
		if config == nil {
			return configNotFound()
		}
		if err := apply(config); err != nil {
			return err
		}
		if err := st.Config.Save(ctx, config); err != nil {
			return err
		}
		// Read in the transaction so the shared copy carries the new updatedAt and joined org columns.
		if saved, err = st.Config.Find(ctx, pgtx.Primary); err != nil {
			return err
		}
		if saved == nil {
			return configNotFound()
		}
		tx.AfterCommit(func(ctx context.Context) {
			if err := s.deps.Cache.Set(ctx, saved); err != nil {
				s.logger.ErrorContext(ctx, "Failed to rewrite shared instance config", "error", err)
			}
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	return saved, nil
}

func (s *Service) readConfig(ctx context.Context, from pgtx.ReadFrom) (*models.InstanceConfig, error) {
	if from == pgtx.Primary {
		return s.findInDatabase(ctx, from)
	}
	cached, err := s.deps.Cache.Get(ctx)
	if err != nil {
		s.logger.WarnContext(ctx, "Failed to read shared instance config; reading the database", "error", err)
	}
	if cached != nil {
		return cached, nil
	}
	config, err := s.findInDatabase(ctx, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Cache.SetIfAbsent(ctx, config); err != nil {
		s.logger.WarnContext(ctx, "Failed to write shared instance config", "error", err)
	}
	return config, nil
}

func (s *Service) findInDatabase(ctx context.Context, from pgtx.ReadFrom) (*models.InstanceConfig, error) {
	config, err := pgtx.FindOnReplicaThenPrimary(ctx, from, s.deps.Store.Find)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, configNotFound()
	}
	return config, nil
}
