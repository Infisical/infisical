// Package service implements PAM discovery: the sources that scan an environment for accounts, their runs, and
// the accounts they stage for import.
// Spec: backend/src/ee/services/pam-discovery/pam-discovery-source-service.ts.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Permission resolves the actor's membership of the PAM project.
type Permission interface {
	// IsProductAdmin fails when the actor is not a member of the project.
	IsProductAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error)
}

type Deps struct {
	Store      store.Store
	Permission Permission
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

// SourceStatus is a source with the outcome of its most recent run.
type SourceStatus struct {
	Source        *models.Source
	LastRunStatus *models.RunStatus
	LastRunError  *string
}

// DiscoveredAccount is a staged account with what runs as it.
type DiscoveredAccount struct {
	models.StagedAccount
	Dependencies []models.Dependency
}

func (s *Service) verifyAdmin(ctx context.Context, actor *auth.Identity, projectID string) error {
	admin, err := s.deps.Permission.IsProductAdmin(ctx, actor, projectID)
	if err != nil {
		return err
	}
	if !admin {
		return errutil.Forbidden("Discovery requires the PAM product Admin role")
	}
	return nil
}

func sourceNotFound(id uuid.UUID) error {
	return errutil.NotFound("Discovery source with ID '%s' not found", id)
}

// findSource loads a source the request addresses; discoveryType is nil on routes shared by every type.
func (s *Service) findSource(ctx context.Context, projectID string, id uuid.UUID, discoveryType *models.Type) (*models.Source, error) {
	src, err := s.deps.Store.FindSource(ctx, id)
	if err != nil {
		return nil, err
	}
	if src == nil || !src.IsAddressedBy(projectID, discoveryType) {
		return nil, sourceNotFound(id)
	}
	return src, nil
}

func (s *Service) withLastRun(ctx context.Context, sources []*models.Source) ([]SourceStatus, error) {
	ids := make([]uuid.UUID, 0, len(sources))
	for _, src := range sources {
		ids = append(ids, src.ID())
	}
	latest, err := s.deps.Store.LatestRuns(ctx, ids)
	if err != nil {
		return nil, err
	}
	out := make([]SourceStatus, 0, len(sources))
	for _, src := range sources {
		status := SourceStatus{Source: src}
		if run, ok := latest[src.ID()]; ok {
			runStatus := run.Status
			status.LastRunStatus, status.LastRunError = &runStatus, run.ErrorMessage
		}
		out = append(out, status)
	}
	return out, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID, search string) ([]SourceStatus, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	sources, err := s.deps.Store.ListSources(ctx, projectID, search)
	if err != nil {
		return nil, err
	}
	return s.withLastRun(ctx, sources)
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, projectID string, discoveryType models.Type, id uuid.UUID) (*SourceStatus, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	src, err := s.findSource(ctx, projectID, id, &discoveryType)
	if err != nil {
		return nil, err
	}
	withRun, err := s.withLastRun(ctx, []*models.Source{src})
	if err != nil {
		return nil, err
	}
	return &withRun[0], nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, projectID string, discoveryType models.Type, id uuid.UUID) (*models.Source, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if _, err := s.findSource(ctx, projectID, id, &discoveryType); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.DeleteSource(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, sourceNotFound(id)
	}
	return deleted, nil
}

// Create is not ported yet: it needs gateway attachment checks and decryption of the credential accounts.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, projectID string, _ models.Type) (*SourceStatus, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	return nil, errutil.NotImplemented("Creating PAM discovery sources is not supported yet")
}

// Update is not ported yet for the same reasons as Create.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, projectID string, discoveryType models.Type, id uuid.UUID) (*SourceStatus, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if _, err := s.findSource(ctx, projectID, id, &discoveryType); err != nil {
		return nil, err
	}
	return nil, errutil.NotImplemented("Updating PAM discovery sources is not supported yet")
}

// TriggerScan validates the request like the TS service, then refuses: the scan worker is not ported, so
// enqueuing a job nothing runs would report a scan that never happens.
func (s *Service) TriggerScan(ctx context.Context, actor *auth.Identity, projectID string, discoveryType models.Type, id uuid.UUID) error {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return err
	}
	if _, err := s.findSource(ctx, projectID, id, &discoveryType); err != nil {
		return err
	}
	running, err := s.deps.Store.HasRunningRun(ctx, id)
	if err != nil {
		return err
	}
	if running {
		return errutil.BadRequest("A scan is already in progress for this source")
	}
	return errutil.NotImplemented("PAM discovery scans are not supported yet")
}

func (s *Service) ListRuns(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, offset, limit int) ([]models.Run, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if _, err := s.findSource(ctx, projectID, id, nil); err != nil {
		return nil, err
	}
	return s.deps.Store.ListRuns(ctx, id, offset, limit)
}

func (s *Service) ListDiscovered(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, page models.Page) ([]DiscoveredAccount, int, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, 0, err
	}
	if _, err := s.findSource(ctx, projectID, id, nil); err != nil {
		return nil, 0, err
	}
	staged, total, err := s.deps.Store.ListStaged(ctx, id, page)
	if err != nil {
		return nil, 0, err
	}
	ids := make([]uuid.UUID, 0, len(staged))
	for _, a := range staged {
		ids = append(ids, a.ID)
	}
	deps, err := s.deps.Store.DependenciesOf(ctx, ids)
	if err != nil {
		return nil, 0, err
	}
	byAccount := map[uuid.UUID][]models.Dependency{}
	for _, d := range deps {
		byAccount[d.DiscoveredAccountID] = append(byAccount[d.DiscoveredAccountID], d)
	}
	accounts := make([]DiscoveredAccount, 0, len(staged))
	for _, a := range staged {
		accounts = append(accounts, DiscoveredAccount{StagedAccount: a, Dependencies: byAccount[a.ID]})
	}
	return accounts, total, nil
}

func (s *Service) ListStale(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, page models.Page) ([]models.StaleAccount, int, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, 0, err
	}
	if _, err := s.findSource(ctx, projectID, id, nil); err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListStale(ctx, id, page)
}

// Import is not ported yet: it creates PAM accounts through the accounts domain and may rotate their passwords.
func (s *Service) Import(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) error {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return err
	}
	if _, err := s.findSource(ctx, projectID, id, nil); err != nil {
		return err
	}
	return errutil.NotImplemented("Importing discovered PAM accounts is not supported yet")
}
