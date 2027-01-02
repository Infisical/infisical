// Package service reads a folder's commit history for point-in-time recovery.
// Spec: backend/src/services/folder-commit/folder-commit-service.ts (getCommitsCount, getCommitsForFolder,
// getCommitAuthorsForFolder) and backend/src/ee/services/pit/pit-service.ts.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	commitmodels "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Access answers the actor's read checks on one project.
type Access interface {
	CanReadCommits(environment, secretPath string) bool
	CanReadSecretValue(environment, secretPath, key string, tagSlugs []string) bool
	CanEditSecret(environment, secretPath, key string, tagSlugs []string) bool
}

type Permission interface {
	ProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) (Access, error)
}

// Location is where a folder sits: its environment's slug and its absolute path.
type Location struct {
	EnvSlug    string
	Path       string
	FolderName string
}

type Folders interface {
	// FindBySecretPath resolves a folder by its path; a missing environment or folder is (nil, nil).
	FindBySecretPath(ctx context.Context, projectID, environment, secretPath string) (*uuid.UUID, error)
	// Locate is nil when the folder is gone or its environment is pending deletion or in another project.
	Locate(ctx context.Context, projectID string, folderID uuid.UUID) (*Location, error)
}

type Decrypter interface {
	Decrypt(cipherText []byte) ([]byte, error)
}

type Encrypter interface {
	Encrypt(plainText []byte) ([]byte, error)
}

type Ciphers interface {
	ProjectDecrypter(ctx context.Context, projectID string) (Decrypter, error)
	ProjectEncrypter(ctx context.Context, projectID string) (Encrypter, error)
}

// States rebuilds a folder's resources as they were at a commit.
type States interface {
	StateAtCommit(ctx context.Context, commitID uuid.UUID, projectID string) ([]commitmodels.Resource, error)
	// Compare lists what turns the folder's state at current into its state at target.
	Compare(ctx context.Context, currentID, targetID uuid.UUID, projectID string) ([]commitmodels.Difference, error)
}

type Deps struct {
	Commits    store.Store
	Permission Permission
	Folders    Folders
	Ciphers    Ciphers
	States     States
	Tx         pgtx.Runner[store.Store]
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
	access, err := s.deps.Permission.ProjectAccess(ctx, actor, ref.ProjectID)
	if err != nil {
		return err
	}
	return assertReadCommits(access, ref.Environment, ref.Path)
}

func assertReadCommits(access Access, environment, secretPath string) error {
	if !access.CanReadCommits(environment, secretPath) {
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
