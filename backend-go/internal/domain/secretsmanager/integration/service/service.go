// Package service holds the use cases of legacy native integrations that remain after their
// deprecation: read, retarget, manually sync and delete. Creating one is refused in the handler.
package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/secretsmanager/integration/models"
	"github.com/infisical/api/internal/domain/secretsmanager/integration/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is a project permission action on the integrations subject.
type Action string

const (
	ActionRead   Action = "read"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

// Ability is the actor's Secret Manager permission in one project.
type Ability interface {
	AssertIntegrations(action Action) error
	// AssertSecretReadValue passes when the actor may read secret values at the folder.
	AssertSecretReadValue(environment, secretPath string) error
}

type Permission interface {
	SecretsAbility(ctx context.Context, actor *auth.Identity, projectID string) (Ability, error)
}

// Folder is a live folder an integration can read from.
type Folder struct {
	Environment models.Environment
}

type Folders interface {
	// FindBySecretPath returns nil when the environment or path does not exist.
	FindBySecretPath(ctx context.Context, projectID, environment, secretPath string) (*Folder, error)
}

// SyncRequest asks the integration sync worker to push a folder's secrets to every integration
// reading from it.
type SyncRequest struct {
	ProjectID   string
	Environment string
	SecretPath  string
	IsManual    bool
	ActorID     string
}

type SyncQueue interface {
	EnqueueIntegrationSync(ctx context.Context, req SyncRequest) error
}

type Credentials interface {
	// AWSAssumeRoleARN returns the decrypted IAM role ARN of the integration auth, "" when none.
	AWSAssumeRoleARN(ctx context.Context, projectID, integrationAuthID string) (string, error)
}

type Deps struct {
	Store       store.Store
	Permission  Permission
	Folders     Folders
	Sync        SyncQueue
	Credentials Credentials
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func (s *Service) load(ctx context.Context, actor *auth.Identity, id string, action Action) (*models.Integration, Ability, error) {
	in, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	if in == nil {
		return nil, nil, errutil.NotFound("Integration with ID '%s' not found", id)
	}
	ability, err := s.deps.Permission.SecretsAbility(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, nil, err
	}
	if err := ability.AssertIntegrations(action); err != nil {
		return nil, nil, err
	}
	return in, ability, nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id string) (*models.Integration, error) {
	in, _, err := s.load(ctx, actor, id, ActionRead)
	return in, err
}

// AWSIAMRole returns the name of the IAM role the integration assumes; nil when it uses keys.
func (s *Service) AWSIAMRole(ctx context.Context, actor *auth.Identity, id string) (*string, error) {
	in, _, err := s.load(ctx, actor, id, ActionRead)
	if err != nil {
		return nil, err
	}
	arn, err := s.deps.Credentials.AWSAssumeRoleARN(ctx, in.ProjectID, in.IntegrationAuthID)
	if err != nil || arn == "" {
		return nil, err
	}
	role, ok := models.RoleName(arn)
	if !ok {
		return nil, nil
	}
	return &role, nil
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, id string, change *models.Retarget) (*models.Integration, error) {
	in, ability, err := s.load(ctx, actor, id, ActionEdit)
	if err != nil {
		return nil, err
	}
	environment, secretPath := in.SourceFolder(change)
	if (change.Environment != nil && *change.Environment != "") || change.SecretPath != "" {
		if err := ability.AssertSecretReadValue(environment, secretPath); err != nil {
			return nil, err
		}
	}
	folder, err := s.deps.Folders.FindBySecretPath(ctx, in.ProjectID, environment, secretPath)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with path '%s' not found in environment with slug '%s'", secretPath, environment)
	}
	in.Retarget(change, folder.Environment)
	updated, err := s.deps.Store.SaveTarget(ctx, in)
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, errutil.NotFound("Integration with ID '%s' not found", id)
	}
	if err := s.deps.Sync.EnqueueIntegrationSync(ctx, SyncRequest{
		ProjectID: in.ProjectID, Environment: folder.Environment.Slug, SecretPath: secretPath,
	}); err != nil {
		return nil, err
	}
	return updated, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id string, deleteSecrets bool) (*models.Integration, error) {
	if _, _, err := s.load(ctx, actor, id, ActionDelete); err != nil {
		return nil, err
	}
	if deleteSecrets {
		// TODO(port): legacy-integrations-migration — removing synced secrets calls each provider's API.
		return nil, errutil.NotImplemented("Deleting an integration's secrets from the third party is not yet supported")
	}
	deleted, err := s.deps.Store.Delete(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.NotFound("Integration with ID '%s' not found", id)
	}
	return deleted, nil
}

func (s *Service) Sync(ctx context.Context, actor *auth.Identity, id string) (*models.Integration, error) {
	in, _, err := s.load(ctx, actor, id, ActionRead)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Sync.EnqueueIntegrationSync(ctx, SyncRequest{
		ProjectID: in.ProjectID, Environment: in.Environment.Slug, SecretPath: in.SecretPath,
		IsManual: true, ActorID: actor.ActorID.String(),
	}); err != nil {
		return nil, err
	}
	return in, nil
}
