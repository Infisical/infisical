// Package service reads a folder's commit history for point-in-time recovery.
// Spec: backend/src/services/folder-commit/folder-commit-service.ts (getCommitsCount, getCommitsForFolder,
// getCommitAuthorsForFolder) and backend/src/ee/services/pit/pit-service.ts.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Permission answers whether the actor may read commits at a folder of the project.
type Permission interface {
	CanReadCommits(ctx context.Context, actor *auth.Identity, projectID, environment, secretPath string) (bool, error)
}

// Folders resolves a folder by its path; a missing environment or folder is (nil, nil).
type Folders interface {
	FindBySecretPath(ctx context.Context, projectID, environment, secretPath string) (*uuid.UUID, error)
}

type Deps struct {
	Commits    store.Store
	Permission Permission
	Folders    Folders
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

// FolderRef names a folder by project, environment slug and path.
type FolderRef struct {
	ProjectID   string
	Environment string
	Path        string
}

func (s *Service) assertRead(ctx context.Context, actor *auth.Identity, ref FolderRef) error {
	ok, err := s.deps.Permission.CanReadCommits(ctx, actor, ref.ProjectID, ref.Environment, ref.Path)
	if err != nil {
		return err
	}
	if !ok {
		return errutil.Forbidden("You are not allowed to read on commits").WithName("PermissionDenied")
	}
	return nil
}

// folder checks read permission before the lookup, so a caller without access cannot probe which paths exist.
func (s *Service) folder(ctx context.Context, actor *auth.Identity, ref FolderRef, notFound *errutil.Error) (uuid.UUID, error) {
	if err := s.assertRead(ctx, actor, ref); err != nil {
		return uuid.Nil, err
	}
	id, err := s.deps.Folders.FindBySecretPath(ctx, ref.ProjectID, ref.Environment, ref.Path)
	if err != nil {
		return uuid.Nil, err
	}
	if id == nil {
		return uuid.Nil, notFound
	}
	return *id, nil
}

func folderNotFoundAtPath(ref FolderRef) *errutil.Error {
	return errutil.NotFound("Folder not found for path '%s' in environment '%s'", ref.Path, ref.Environment)
}

type Count struct {
	Count    int
	FolderID uuid.UUID
}

func (s *Service) Count(ctx context.Context, actor *auth.Identity, ref FolderRef) (*Count, error) {
	folderID, err := s.folder(ctx, actor, ref, errutil.NotFound("Folder not found for project ID %s, environment %s, path %s",
		ref.ProjectID, ref.Environment, ref.Path))
	if err != nil {
		return nil, err
	}
	n, err := s.deps.Commits.CountByFolder(ctx, folderID)
	if err != nil {
		return nil, err
	}
	return &Count{Count: n, FolderID: folderID}, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, ref FolderRef, opts models.ListOptions) (*models.Page, error) {
	folderID, err := s.folder(ctx, actor, ref, folderNotFoundAtPath(ref))
	if err != nil {
		return nil, err
	}
	return s.deps.Commits.ListByFolder(ctx, folderID, opts)
}

func (s *Service) Authors(ctx context.Context, actor *auth.Identity, ref FolderRef) ([]models.Author, error) {
	folderID, err := s.folder(ctx, actor, ref, folderNotFoundAtPath(ref))
	if err != nil {
		return nil, err
	}
	return s.deps.Commits.ListAuthors(ctx, folderID)
}
