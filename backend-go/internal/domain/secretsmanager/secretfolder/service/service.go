// Package service holds the secret folder use cases: create, rename, delete and read folders
// in a project environment, recording each write as a folder version and a folder commit.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a permission action on the secret-folders subject.
type Action string

const (
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

// Ability answers permission questions for one actor in one project.
type Ability interface {
	Can(action Action, environment, secretPath string) bool
	// DeniedByRule reports whether the rule that decides action on the path is an explicit denial.
	DeniedByRule(action Action, environment, secretPath string) bool
	CanReadChangeRequests() bool
}

type Permission interface {
	// ProjectAbility fails when the actor has no access to the project.
	ProjectAbility(ctx context.Context, actor *auth.Identity, projectID string) (Ability, error)
}

type Environment struct {
	ID        uuid.UUID
	ProjectID string
	Name      string
	Slug      string
}

type Environments interface {
	FindBySlug(ctx context.Context, projectID, slug string) (*Environment, error)
	FindByID(ctx context.Context, id uuid.UUID) (*Environment, error)
}

// Capacity refuses going past the plan's folder limit.
type Capacity interface {
	AssertWithin(used, adding int, describe func(max int) string) error
}

type Limits interface {
	FolderCapacity(ctx context.Context, orgID uuid.UUID) (Capacity, error)
}

// Commits records folder commits in the caller's transaction.
type Commits interface {
	Record(ctx context.Context, tx *pgtx.Tx, commit models.Commit) error
}

type ModificationType string

const (
	ModificationCreated ModificationType = "created"
	ModificationUpdated ModificationType = "updated"
	ModificationDeleted ModificationType = "deleted"
)

// FolderModified is the com.infisical.secrets.folder.modified.v1 event.
type FolderModified struct {
	FolderID    uuid.UUID
	ProjectID   string
	Environment string
	SecretPath  string
	Type        ModificationType
	// PreviousSecretPath is set on a rename.
	PreviousSecretPath string
}

type Events interface {
	FoldersModified(ctx context.Context, tx *pgtx.Tx, events []FolderModified) error
}

type Caches interface {
	InvalidateSecrets(ctx context.Context, projectID string) error
	InvalidateFolderGrants(ctx context.Context, projectID string) error
}

// Guards reads tables other domains own, inside the folder transaction.
type Guards interface {
	FolderIDsWithOpenChangeRequests(ctx context.Context, folderIDs []uuid.UUID) ([]uuid.UUID, error)
	// HoldsSecrets reports whether a secret or dynamic secret lives directly in the folder.
	HoldsSecrets(ctx context.Context, folderID uuid.UUID) (bool, error)
}

type Stores struct {
	Folders store.Store
	Guards  Guards
}

type Deps struct {
	Folders      store.Store
	Tx           pgtx.Runner[Stores]
	Permission   Permission
	Environments Environments
	Projects     Projects
	Limits       Limits
	Commits      Commits
	Events       Events
	Caches       Caches
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func forbidden(action Action) error {
	return errutil.Forbidden("You are not allowed to %s on %s", action, "secret-folders").WithName("PermissionDenied")
}

func (s *Service) assert(ctx context.Context, actor *auth.Identity, projectID string, action Action, environment, secretPath string) (Ability, error) {
	ability, err := s.deps.Permission.ProjectAbility(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if !ability.Can(action, environment, secretPath) {
		return nil, forbidden(action)
	}
	return ability, nil
}

func (s *Service) invalidate(ctx context.Context, projectID string) error {
	if err := s.deps.Caches.InvalidateSecrets(ctx, projectID); err != nil {
		return err
	}
	return s.deps.Caches.InvalidateFolderGrants(ctx, projectID)
}

// resolve returns the folder at secretPath in the environment, nil when any segment is missing.
func resolve(ctx context.Context, folders store.Store, envID uuid.UUID, secretPath string) (*models.Folder, *models.Tree, error) {
	segments, err := models.ParseSecretPath(secretPath)
	if err != nil {
		return nil, nil, err
	}
	all, err := folders.ListByEnv(ctx, envID)
	if err != nil {
		return nil, nil, err
	}
	tree := models.NewTree(all)
	return tree.Resolve(segments), tree, nil
}

func commitActorOf(actor *auth.Identity) models.CommitActor {
	return models.CommitActor{Type: string(actor.Actor), ID: actor.ActorID.String()}
}

// commit records the changes in the history of folderID.
func (s *Service) commit(ctx context.Context, tx *pgtx.Tx, actor models.CommitActor, message string, folderID uuid.UUID, changes []models.Change) error {
	return s.deps.Commits.Record(ctx, tx, models.Commit{Actor: actor, Message: message, FolderID: folderID, Changes: changes})
}
