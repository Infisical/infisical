// Package service holds the secret import use cases: a folder reading the secrets of another folder
// of the same project, in position order.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a permission action on the secret-imports subject.
type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

type Ability interface {
	Can(action Action, environment, secretPath string) bool
	CanDescribeSecrets(environment, secretPath string) bool
	CanReadSecretValue(environment, secretPath, key string, tagSlugs []string) bool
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

// Folder is a folder with the environment it belongs to and its path.
type Folder struct {
	ID          uuid.UUID
	Environment Environment
	Path        string
}

type Folders interface {
	FindByPath(ctx context.Context, projectID, environment, secretPath string) (*Folder, error)
	FindByID(ctx context.Context, id uuid.UUID) (*Folder, error)
}

type Projects interface {
	// AssertWritable refuses a project whose secrets are being upgraded.
	AssertWritable(ctx context.Context, projectID string) error
}

type Capacity interface {
	AssertWithin(used, adding int, describe func(max int) string) error
}

type Limits interface {
	ImportCapacity(ctx context.Context, orgID uuid.UUID) (Capacity, error)
}

// Policy is the secret change policy governing a folder.
type Policy struct {
	Name                   string
	EnforceOnSecretImports bool
}

// TxFolders is what imports need from folders inside their transaction.
type TxFolders interface {
	// LockForUpdate orders the import write after a concurrent rename of the folder.
	LockForUpdate(ctx context.Context, ids []uuid.UUID) error
	PathOf(ctx context.Context, projectID string, folderID uuid.UUID) (string, bool, error)
	// DeleteAt deletes the folder at secretPath, returning its id, or nil when there is none.
	DeleteAt(ctx context.Context, projectID, environment, secretPath string) (*uuid.UUID, error)
}

type Policies interface {
	SecretChangePolicy(ctx context.Context, projectID, environment, secretPath string) (*Policy, error)
}

type Stores struct {
	Imports  store.Store
	Folders  TxFolders
	Policies Policies
}

type ModificationType string

const (
	ModificationCreated ModificationType = "created"
	ModificationUpdated ModificationType = "updated"
	ModificationDeleted ModificationType = "deleted"
)

// ImportModified is the com.infisical.secrets.secret-import.modified.v1 event. Environment and
// SecretPath are the folder the import lives in.
type ImportModified struct {
	ImportID    uuid.UUID
	ProjectID   string
	Environment string
	SecretPath  string
	Type        ModificationType
}

type FolderDeleted struct {
	FolderID    uuid.UUID
	ProjectID   string
	Environment string
	SecretPath  string
}

type Events interface {
	ImportModified(ctx context.Context, tx *pgtx.Tx, event ImportModified) error
	FolderDeleted(ctx context.Context, tx *pgtx.Tx, event FolderDeleted) error
}

type Caches interface {
	InvalidateSecrets(ctx context.Context, projectID string) error
}

// SyncRequest queues the integrations, webhooks and replications of a folder after its imports change.
type SyncRequest struct {
	ProjectID   string
	Environment Environment
	SecretPath  string
	Actor       *auth.Identity
}

type Syncs interface {
	SyncSecrets(ctx context.Context, req SyncRequest) error
}

type Deps struct {
	Imports      store.Store
	Tx           pgtx.Runner[Stores]
	Permission   Permission
	Environments Environments
	Folders      Folders
	Projects     Projects
	Limits       Limits
	Events       Events
	Caches       Caches
	Syncs        Syncs

	SourceFolders FolderResolver
	Secrets       SecretReader
	Ciphers       Ciphers
	CrossProject  CrossProject
	ReadLimits    ReadLimits
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// Detailed is an import with the environment it reads from.
type Detailed struct {
	Import *models.Import
	Source Environment
}

func forbidden(action Action, subject string) error {
	return errutil.Forbidden("You are not allowed to %s on %s", action, subject).WithName("PermissionDenied")
}

func (s *Service) assert(ctx context.Context, actor *auth.Identity, projectID string, action Action, environment, secretPath string) (Ability, error) {
	ability, err := s.deps.Permission.ProjectAbility(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if !ability.Can(action, environment, secretPath) {
		return nil, forbidden(action, "secret-imports")
	}
	return ability, nil
}

func assertDescribe(ability Ability, environment, secretPath string) error {
	if !ability.CanDescribeSecrets(environment, secretPath) {
		return forbidden("describeSecret", "secrets")
	}
	return nil
}

func (s *Service) folder(ctx context.Context, projectID, environment, secretPath string) (*Folder, error) {
	folder, err := s.deps.Folders.FindByPath(ctx, projectID, environment, secretPath)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with path '%s' in environment with slug '%s' not found", secretPath, environment)
	}
	return folder, nil
}

// assertNotCyclic refuses an import whose source folder already imports the destination folder.
func (s *Service) assertNotCyclic(ctx context.Context, projectID string, dest *Folder, secretPath string, source *Environment, sourcePath string) error {
	sourceFolder, err := s.deps.Folders.FindByPath(ctx, projectID, source.Slug, sourcePath)
	if err != nil || sourceFolder == nil {
		return err
	}
	back, err := s.deps.Imports.FindReading(ctx, sourceFolder.ID, dest.Environment.ID, secretPath)
	if err != nil {
		return err
	}
	if back != nil {
		return errutil.BadRequest("Cyclic import not allowed")
	}
	return nil
}

// assertSourceNotImported refuses a second import of the same kind from the same source.
func assertSourceNotImported(ctx context.Context, st Stores, folderID uuid.UUID, folderPath string, source *Environment, sourcePath string, replication bool, exclude uuid.UUID) error {
	existing, err := st.Imports.ListAllInFolder(ctx, folderID)
	if err != nil {
		return err
	}
	for _, imp := range existing {
		if imp.ID() != exclude && imp.Duplicates(source.ID, sourcePath, replication) {
			kind := "imports"
			if replication {
				kind = "replicates"
			}
			return errutil.Conflict("Folder '%s' already %s secrets from '%s' in environment '%s'. Use the existing import instead of adding another.",
				folderPath, kind, models.CanonicalPath(sourcePath), source.Slug)
		}
	}
	return nil
}

// assertDirectImportAllowed refuses a direct import into a folder whose change policy requires imports to
// respect approvals. Renames lock every folder they move, so the path read after the lock is where the
// import lands.
func assertDirectImportAllowed(ctx context.Context, st Stores, projectID, environment string, folderID uuid.UUID) error {
	if err := st.Folders.LockForUpdate(ctx, []uuid.UUID{folderID}); err != nil {
		return err
	}
	folderPath, ok, err := st.Folders.PathOf(ctx, projectID, folderID)
	if err != nil {
		return err
	}
	if !ok {
		return errutil.NotFound("Failed to retrieve path for folder with ID '%s'", folderID)
	}
	policy, err := st.Policies.SecretChangePolicy(ctx, projectID, environment, folderPath)
	if err != nil {
		return err
	}
	if policy != nil && policy.EnforceOnSecretImports {
		return errutil.BadRequest("The change policy '%s' requires approval for imported secrets in this folder, so imports from this project must respect approval policies. Create an import that respects approval policies instead.", policy.Name)
	}
	return nil
}

func (s *Service) afterWrite(ctx context.Context, actor *auth.Identity, projectID string, folder *Folder, secretPath string) error {
	if err := s.deps.Syncs.SyncSecrets(ctx, SyncRequest{ProjectID: projectID, Environment: folder.Environment, SecretPath: secretPath, Actor: actor}); err != nil {
		return err
	}
	return s.deps.Caches.InvalidateSecrets(ctx, projectID)
}
