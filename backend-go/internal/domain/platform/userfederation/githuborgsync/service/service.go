// Package service holds the rules for an org's GitHub organization sync config.
// Spec: backend/src/domains/platform/user-federation/ee/services/github-org-sync/service.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is an org permission action on the GitHub org sync subject.
type Action string

const (
	ActionCreate Action = "create"
	ActionRead   Action = "read"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

type Permission interface {
	// AssertGithubOrgSync returns a Forbidden error unless the actor's org is a root org that
	// grants the actor action on GitHub org sync.
	AssertGithubOrgSync(ctx context.Context, actor *auth.Identity, action Action) error
	// AssertManualSync is the same for editing the manual sync subject.
	AssertManualSync(ctx context.Context, actor *auth.Identity) error
}

type License interface {
	GetPlan(ctx context.Context, orgID uuid.UUID) *licensemodels.Plan
}

// OrgCipher encrypts under the org's data key.
type OrgCipher interface {
	Encrypt(ctx context.Context, orgID uuid.UUID, plaintext []byte) ([]byte, error)
	Decrypt(ctx context.Context, orgID uuid.UUID, ciphertext []byte) ([]byte, error)
}

type Github interface {
	// AssertOrganizationReadable refuses unless GitHub shows the organization to the token, or to
	// anyone when accessToken is empty.
	AssertOrganizationReadable(ctx context.Context, accessToken, organizationName string) error
}

type Deps struct {
	Store      store.Store
	Permission Permission
	License    License
	Cipher     OrgCipher
	Github     Github
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "github-org-sync")), deps: deps}
}

func configMissing(orgID uuid.UUID) string {
	return "Organization " + orgID.String() + " GitHub organization sync config missing."
}

func (s *Service) assertPlan(ctx context.Context, orgID uuid.UUID, message string) error {
	return s.deps.License.GetPlan(ctx, orgID).AssertWithMessage(licensemodels.FeatureGithubOrgSync, message)
}

func (s *Service) GetConfig(ctx context.Context, actor *auth.Identity) (*models.Config, error) {
	if err := s.deps.Permission.AssertGithubOrgSync(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	config, err := s.deps.Store.FindByOrgID(ctx, actor.OrgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, errutil.NotFound("%s", configMissing(actor.OrgID))
	}
	return config, nil
}

// CreateInput is what an admin sets. An empty AccessToken stores none, and the organization must
// then be one GitHub shows anyone.
type CreateInput struct {
	GithubOrgName string
	AccessToken   string
	IsActive      bool
}

func (s *Service) CreateConfig(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.Config, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertGithubOrgSync(ctx, actor, ActionCreate); err != nil {
		return nil, err
	}
	err := s.assertPlan(ctx, orgID, "Failed to create github organization team sync due to plan restriction. Upgrade plan to create github organization sync.")
	if err != nil {
		return nil, err
	}
	existing, err := s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, store.AlreadyConfigured(orgID)
	}
	if err := s.deps.Github.AssertOrganizationReadable(ctx, in.AccessToken, in.GithubOrgName); err != nil {
		return nil, err
	}
	encryptedToken, err := s.encrypt(ctx, orgID, in.AccessToken)
	if err != nil {
		return nil, err
	}
	return s.deps.Store.Insert(ctx, models.New(orgID, in.GithubOrgName, in.IsActive, encryptedToken, time.Now()))
}

// UpdateInput changes a config. An empty name or token keeps the stored one; a nil IsActive keeps
// the current state.
type UpdateInput struct {
	GithubOrgName string
	AccessToken   string
	IsActive      *bool
}

// UpdateConfig checks a new name or token against GitHub before saving.
func (s *Service) UpdateConfig(ctx context.Context, actor *auth.Identity, in UpdateInput) (*models.Config, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertGithubOrgSync(ctx, actor, ActionEdit); err != nil {
		return nil, err
	}
	err := s.assertPlan(ctx, orgID, "Failed to update github organization team sync due to plan restriction. Upgrade plan to update github organization sync.")
	if err != nil {
		return nil, err
	}
	// The primary: the write below is built from this read, and a replica may lag the last write.
	config, err := s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, errutil.BadRequest("%s", configMissing(orgID))
	}
	encryptedToken, err := s.encrypt(ctx, orgID, in.AccessToken)
	if err != nil {
		return nil, err
	}
	mustVerifyAccess := config.Reconfigure(models.Patch{GithubOrgName: in.GithubOrgName, IsActive: in.IsActive, EncryptedAccessToken: encryptedToken})
	if mustVerifyAccess {
		accessToken := in.AccessToken
		if accessToken == "" {
			if accessToken, err = s.decryptAccessToken(ctx, config); err != nil {
				return nil, err
			}
		}
		if err := s.deps.Github.AssertOrganizationReadable(ctx, accessToken, config.GithubOrgName()); err != nil {
			return nil, err
		}
	}
	saved, err := s.deps.Store.SaveConfiguration(ctx, config)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, errutil.BadRequest("%s", configMissing(orgID))
	}
	return saved, nil
}

func (s *Service) DeleteConfig(ctx context.Context, actor *auth.Identity) (*models.Config, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertGithubOrgSync(ctx, actor, ActionDelete); err != nil {
		return nil, err
	}
	err := s.assertPlan(ctx, orgID, "Failed to delete github organization team sync due to plan restriction. Upgrade plan to delete github organization sync.")
	if err != nil {
		return nil, err
	}
	config, err := s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, errutil.BadRequest("%s", configMissing(orgID))
	}
	deleted, err := s.deps.Store.Delete(ctx, config.ID())
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.BadRequest("%s", configMissing(orgID))
	}
	return deleted, nil
}

// SyncAllTeams runs the checks that come before the sync, then refuses: writing group memberships
// needs the access-control unit's group services.
// TODO(port): access-control — make each team's group hold the team's members who signed in with GitHub.
func (s *Service) SyncAllTeams(ctx context.Context, actor *auth.Identity) error {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertManualSync(ctx, actor); err != nil {
		return err
	}
	err := s.assertPlan(ctx, orgID, "Failed to sync all GitHub teams due to plan restriction. Upgrade plan to use GitHub organization sync.")
	if err != nil {
		return err
	}
	config, err := s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Replica)
	if err != nil {
		return err
	}
	if config == nil || !config.IsSyncEnabled() {
		return errutil.BadRequest("GitHub organization sync is not configured or not active")
	}
	accessToken, err := s.decryptAccessToken(ctx, config)
	if err != nil {
		return err
	}
	if accessToken == "" {
		return errutil.BadRequest("GitHub organization access token is required. Please set a token first.")
	}
	return errutil.NotImplemented("Syncing all GitHub teams is not available on this server yet")
}

// encrypt returns nil for an empty token.
func (s *Service) encrypt(ctx context.Context, orgID uuid.UUID, accessToken string) ([]byte, error) {
	if accessToken == "" {
		return nil, nil
	}
	return s.deps.Cipher.Encrypt(ctx, orgID, []byte(accessToken))
}

// decryptAccessToken returns "" for a config with no token.
func (s *Service) decryptAccessToken(ctx context.Context, config *models.Config) (string, error) {
	if len(config.EncryptedAccessToken()) == 0 {
		return "", nil
	}
	plaintext, err := s.deps.Cipher.Decrypt(ctx, config.OrgID(), config.EncryptedAccessToken())
	return string(plaintext), err
}
