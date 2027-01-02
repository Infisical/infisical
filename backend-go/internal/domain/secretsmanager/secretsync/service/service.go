// Package service holds the secret sync use cases: CRUD, the duplicate-destination and
// folder-conflict checks, and queueing sync, import and remove jobs.
//
// Permission checks follow the TS service order, which decides 403 vs 404: a sync is looked up
// first, then the actor's permission on its project is checked with the sync's environment,
// secret path and connection as subject fields.
package service

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"log/slog"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/registry"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Action string

const (
	ActionRead          Action = "read"
	ActionCreate        Action = "create"
	ActionEdit          Action = "edit"
	ActionDelete        Action = "delete"
	ActionSyncSecrets   Action = "sync-secrets"
	ActionImportSecrets Action = "import-secrets"
	ActionRemoveSecrets Action = "remove-secrets"
)

// Subject narrows a secret-syncs permission check to one sync's fields.
type Subject struct {
	Environment  string
	SecretPath   string
	ConnectionID string
}

// Permission is an actor's permission in one project.
type Permission interface {
	// CanSync checks the secret-syncs subject; a nil subject checks the bare subject.
	CanSync(action Action, subject *Subject) bool
	// CanDescribeSecrets is SecretReadAccess.can(describeSecret) on a folder.
	CanDescribeSecrets(environment, secretPath string) bool
}

type Permissions interface {
	ForProject(ctx context.Context, actor *auth.Identity, projectID string) (Permission, error)
}

type Projects interface {
	UsesSecretV2Bridge(ctx context.Context, projectID string) (bool, error)
}

type Orgs interface {
	BlocksDuplicateDestinations(ctx context.Context, orgID uuid.UUID) (bool, error)
}

type Plans interface {
	GetPlan(ctx context.Context, orgID string) *licensemodels.Plan
	GetResourceLimits(ctx context.Context, orgID string) licensemodels.ResourceLimits
}

type Folders interface {
	// Find returns the folder at path in the environment; nil when either is missing.
	Find(ctx context.Context, projectID, environment, path string) (*models.Environment, *models.Folder, error)
	// Tree returns the folder at path and every non-reserved folder below it, paths included.
	Tree(ctx context.Context, projectID, environment, path string) ([]models.Folder, error)
}

type Connections interface {
	// ConnectForProject checks the actor may use the connection in the project and that it is
	// one of app's connections.
	ConnectForProject(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectID, app string) (models.Connection, error)
}

// Jobs queues the sync, import and remove jobs and tells whether one is running.
type Jobs interface {
	IsLocked(ctx context.Context, syncID uuid.UUID) (bool, error)
	QueueSync(ctx context.Context, syncID uuid.UUID) error
	QueueImport(ctx context.Context, syncID uuid.UUID, behavior models.ImportBehavior) error
	QueueRemove(ctx context.Context, syncID uuid.UUID, deleteSyncOnComplete bool) error
	// RequeueSync puts back a sync job that found its sync busy, after a delay.
	RequeueSync(ctx context.Context, syncID uuid.UUID, failedToAcquireLockCount int) error
}

// SecretKeys lists the secret keys a sync would read, per folder.
type SecretKeys interface {
	KeysByFolder(ctx context.Context, projectID string, folders []models.Folder) (map[uuid.UUID][]string, error)
}

// Stores are the stores a transaction hands to the work it runs.
type Stores struct {
	Syncs store.Store
}

type Alerts interface {
	DeleteForSync(ctx context.Context, tx *pgtx.Tx, syncID uuid.UUID) error
}

type Deps struct {
	Store       store.Store
	Permissions Permissions
	Projects    Projects
	Orgs        Orgs
	Plans       Plans
	Folders     Folders
	Connections Connections
	Jobs        Jobs
	SecretKeys  SecretKeys
	Alerts      Alerts
	Tx          pgtx.Runner[Stores]

	Locks           SyncLocks
	ConnectionSlots ConnectionSlots
	Credentials     Credentials
	Secrets         SecretSource
	SecretWriter    SecretWriter
	Failures        FailureNotices
	Audit           AuditLog
	Providers       *provider.Deps
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "secret-sync")), deps: deps}
}

func forbidden(action Action) error {
	return errutil.Forbidden("You are not allowed to %s on %s", action, "secret-syncs").WithName("PermissionDenied")
}

func subjectOf(s *models.SecretSync) *Subject {
	return &Subject{Environment: s.EnvironmentSlug(), SecretPath: s.SecretPath(), ConnectionID: s.ConnectionID().String()}
}

func (s *Service) assert(ctx context.Context, actor *auth.Identity, projectID string, action Action, subject *Subject) (Permission, error) {
	perm, err := s.deps.Permissions.ForProject(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if !perm.CanSync(action, subject) {
		return nil, forbidden(action)
	}
	return perm, nil
}

// writable refuses destinations this version cannot create, change or run syncs for.
func writable(d models.Destination) (registry.Provider, error) {
	if d.Info().Deferred {
		return registry.Provider{}, errutil.BadRequest("%s is not supported in this version", d.Name())
	}
	p, ok := lookupProvider(d)
	if !ok {
		return registry.Provider{}, errutil.NotImplemented("%s syncs are not implemented yet", d.Name())
	}
	return p, nil
}

// checkConfig runs the destination's pre-save check against the config that will be stored.
func (s *Service) checkConfig(ctx context.Context, d models.Destination, config map[string]any, connectionID uuid.UUID) error {
	def, ok := provider.Get(provider.Slug(d))
	if !ok || def.CheckConfig == nil {
		return nil
	}
	raw, err := json.Marshal(config)
	if err != nil {
		return fmt.Errorf("secretsync: encoding destination config: %w", err)
	}
	return def.CheckConfig(ctx, raw, func(ctx context.Context) (provider.Connection, error) {
		return s.deps.Credentials.Reveal(ctx, connectionID)
	})
}

func (s *Service) enterpriseCheck(ctx context.Context, d models.Destination, orgID uuid.UUID, message string) error {
	if !d.Info().Enterprise {
		return nil
	}
	if !s.deps.Plans.GetPlan(ctx, orgID.String()).Has(licensemodels.FeatureEnterpriseSecretSyncs) {
		return errutil.BadRequest("%s", message)
	}
	return nil
}

func notConfiguredFor(id uuid.UUID, d models.Destination) error {
	return errutil.BadRequest("Secret sync with ID \"%s\" is not configured for %s", id, d.Name())
}

// List returns the project's syncs the actor may read, optionally of one destination.
func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string, destination models.Destination) ([]*models.SecretSync, error) {
	perm, err := s.assert(ctx, actor, projectID, ActionRead, nil)
	if err != nil {
		return nil, err
	}
	syncs, err := s.deps.Store.List(ctx, store.Filter{ProjectID: projectID, Destination: destination})
	if err != nil {
		return nil, err
	}
	out := make([]*models.SecretSync, 0, len(syncs))
	for _, sync := range syncs {
		if perm.CanSync(ActionRead, subjectOf(sync)) {
			out = append(out, sync)
		}
	}
	return out, nil
}

func (s *Service) checkFound(ctx context.Context, actor *auth.Identity, sync *models.SecretSync, destination models.Destination) error {
	if _, err := s.assert(ctx, actor, sync.ProjectID(), ActionRead, subjectOf(sync)); err != nil {
		return err
	}
	if !sync.IsFor(destination) {
		return notConfiguredFor(sync.ID(), destination)
	}
	return nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, destination models.Destination, id uuid.UUID) (*models.SecretSync, error) {
	sync, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if sync == nil {
		return nil, errutil.NotFound("Could not find %s Sync with ID \"%s\"", destination.Name(), id)
	}
	if err := s.checkFound(ctx, actor, sync, destination); err != nil {
		return nil, err
	}
	return sync, nil
}

func (s *Service) GetByName(ctx context.Context, actor *auth.Identity, destination models.Destination, projectID, name string) (*models.SecretSync, error) {
	sync, err := s.deps.Store.FindByName(ctx, projectID, name)
	if err != nil {
		return nil, err
	}
	if sync == nil {
		return nil, errutil.NotFound("Could not find %s Sync with name \"%s\"", destination.Name(), name)
	}
	if err := s.checkFound(ctx, actor, sync, destination); err != nil {
		return nil, err
	}
	return sync, nil
}
