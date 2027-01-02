package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Action string

const (
	ActionRead          Action = "read-data-sources"
	ActionCreate        Action = "create-data-sources"
	ActionEdit          Action = "edit-data-sources"
	ActionDelete        Action = "delete-data-sources"
	ActionTriggerScans  Action = "trigger-data-source-scans"
	ActionReadScans     Action = "read-data-source-scans"
	ActionReadResources Action = "read-data-source-resources"
)

type Permission interface {
	AssertDataSources(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

type Plan interface {
	HasSecretScanning(ctx context.Context, orgID string) bool
}

type Projects interface {
	RequestProjectID(ctx context.Context, actor *auth.Identity, explicit, cookie string) (string, error)
}

type Deps struct {
	Store      store.Store
	Permission Permission
	Plan       Plan
	Projects   Projects
	Tx         pgtx.Runner[store.Store]
	Locks      Locks
	Alerts     Alerts
}

// Locks serializes changes to one data source across instances.
type Locks interface {
	// LockDataSource returns a release function, or an error when another request holds the lock.
	LockDataSource(ctx context.Context, dataSourceID uuid.UUID) (release func(context.Context), err error)
}

// Alerts reaps a data source's alerts, which point at it without a foreign key.
type Alerts interface {
	DeleteForDataSource(ctx context.Context, tx *pgtx.Tx, dataSourceID uuid.UUID) error
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

// ProjectRef is how a request names its project: the projectId input, else the UI's cookie.
type ProjectRef struct {
	Explicit string
	Cookie   string
}

const listPlanRestriction = "Failed to access Secret Scanning Data Sources due to plan restriction. Upgrade plan to enable Secret Scanning."

func (s *Service) Options() []models.Option { return models.Options }

// List lists every type when typ is empty.
func (s *Service) List(ctx context.Context, actor *auth.Identity, ref ProjectRef, typ models.Type) (string, []models.DataSource, error) {
	projectID, err := s.deps.Projects.RequestProjectID(ctx, actor, ref.Explicit, ref.Cookie)
	if err != nil {
		return "", nil, err
	}
	if err := s.checkList(ctx, actor, projectID); err != nil {
		return "", nil, err
	}
	dataSources, err := s.deps.Store.ListByProjectID(ctx, projectID, typ)
	return projectID, dataSources, err
}

func (s *Service) ListWithDetails(ctx context.Context, actor *auth.Identity, projectID string) ([]models.Summary, error) {
	if err := s.checkList(ctx, actor, projectID); err != nil {
		return nil, err
	}
	dataSources, err := s.deps.Store.ListByProjectID(ctx, projectID, "")
	if err != nil || len(dataSources) == 0 {
		return []models.Summary{}, err
	}
	ids := make([]uuid.UUID, len(dataSources))
	for i := range dataSources {
		ids[i] = dataSources[i].ID
	}
	scans, err := s.deps.Store.ListScans(ctx, ids)
	if err != nil {
		return nil, err
	}
	resources, err := s.deps.Store.CountResources(ctx, ids)
	if err != nil {
		return nil, err
	}
	unresolved, err := s.deps.Store.CountUnresolvedFindings(ctx, ids)
	if err != nil {
		return nil, err
	}
	scansByDataSource := map[uuid.UUID][]models.Scan{}
	for _, scan := range scans {
		scansByDataSource[scan.DataSourceID] = append(scansByDataSource[scan.DataSourceID], scan)
	}
	out := make([]models.Summary, len(dataSources))
	for i, ds := range dataSources {
		out[i] = models.Summarize(ds, scansByDataSource[ds.ID], resources[ds.ID], unresolved[ds.ID])
	}
	return out, nil
}

func (s *Service) checkList(ctx context.Context, actor *auth.Identity, projectID string) error {
	if !s.deps.Plan.HasSecretScanning(ctx, actor.OrgID.String()) {
		return errutil.BadRequest(listPlanRestriction)
	}
	return s.deps.Permission.AssertDataSources(ctx, actor, projectID, ActionRead)
}
