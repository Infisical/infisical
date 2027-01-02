package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	dataSourcePlanRestriction = "Failed to access Secret Scanning Data Source due to plan restriction. Upgrade plan to enable Secret Scanning."
	resourcesPlanRestriction  = "Failed to access Secret Scanning Resources due to plan restriction. Upgrade plan to enable Secret Scanning."
	scansPlanRestriction      = "Failed to access Secret Scanning Scans due to plan restriction. Upgrade plan to enable Secret Scanning."
)

func notConfiguredFor(id string, typ models.Type) error {
	return errutil.BadRequest("Secret Scanning Data Source with ID %q is not configured for %s", id, typ.DisplayName())
}

// access loads a data source for one action in the TS order: the plan (skipped when planRestriction is empty), the
// lookup, the permission on the data source's project, then the type in the URL.
func (s *Service) access(ctx context.Context, actor *auth.Identity, typ models.Type, id uuid.UUID, planRestriction string, action Action) (*models.DataSource, error) {
	if planRestriction != "" && !s.deps.Plan.HasSecretScanning(ctx, actor.OrgID.String()) {
		return nil, errutil.BadRequest("%s", planRestriction)
	}
	ds, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if ds == nil {
		return nil, errutil.NotFound("Could not find %s Data Source with ID %q", typ.DisplayName(), id)
	}
	if err := s.deps.Permission.AssertDataSources(ctx, actor, ds.ProjectID, action); err != nil {
		return nil, err
	}
	if ds.Type != typ {
		return nil, notConfiguredFor(id.String(), typ)
	}
	return ds, nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, typ models.Type, id uuid.UUID) (*models.DataSource, error) {
	return s.access(ctx, actor, typ, id, dataSourcePlanRestriction, ActionRead)
}

func (s *Service) GetByName(ctx context.Context, actor *auth.Identity, ref ProjectRef, typ models.Type, name string) (string, *models.DataSource, error) {
	projectID, err := s.deps.Projects.RequestProjectID(ctx, actor, ref.Explicit, ref.Cookie)
	if err != nil {
		return "", nil, err
	}
	if !s.deps.Plan.HasSecretScanning(ctx, actor.OrgID.String()) {
		return "", nil, errutil.BadRequest(dataSourcePlanRestriction)
	}
	ds, err := s.deps.Store.FindByName(ctx, projectID, name)
	if err != nil {
		return "", nil, err
	}
	if ds == nil {
		return "", nil, errutil.NotFound("Could not find %s Data Source with name %q", typ.DisplayName(), name)
	}
	if err := s.deps.Permission.AssertDataSources(ctx, actor, projectID, ActionRead); err != nil {
		return "", nil, err
	}
	if ds.Type != typ {
		return "", nil, notConfiguredFor(ds.ID.String(), typ)
	}
	return projectID, ds, nil
}

func (s *Service) ListResources(ctx context.Context, actor *auth.Identity, typ models.Type, id uuid.UUID) (string, []models.Resource, error) {
	ds, err := s.access(ctx, actor, typ, id, resourcesPlanRestriction, ActionReadResources)
	if err != nil {
		return "", nil, err
	}
	resources, err := s.deps.Store.ListResources(ctx, id)
	return ds.ProjectID, resources, err
}

func (s *Service) ListResourceSummaries(ctx context.Context, actor *auth.Identity, typ models.Type, id uuid.UUID, filter models.ResourceFilter) (string, []models.ResourceSummary, int, error) {
	ds, err := s.access(ctx, actor, typ, id, resourcesPlanRestriction, ActionReadResources)
	if err != nil {
		return "", nil, 0, err
	}
	resources, total, err := s.deps.Store.ListResourceSummaries(ctx, id, filter)
	return ds.ProjectID, resources, total, err
}

// ListScans shares the resources plan message with the resource list, as the TS service does.
func (s *Service) ListScans(ctx context.Context, actor *auth.Identity, typ models.Type, id uuid.UUID) (string, []models.ScanRecord, error) {
	ds, err := s.access(ctx, actor, typ, id, resourcesPlanRestriction, ActionReadScans)
	if err != nil {
		return "", nil, err
	}
	scans, err := s.deps.Store.ListScanRecords(ctx, id)
	return ds.ProjectID, scans, err
}

func (s *Service) ListScansWithFindings(ctx context.Context, actor *auth.Identity, typ models.Type, id uuid.UUID) (string, []models.ScanWithFindings, error) {
	ds, err := s.access(ctx, actor, typ, id, scansPlanRestriction, ActionReadScans)
	if err != nil {
		return "", nil, err
	}
	scans, err := s.deps.Store.ListScansWithFindings(ctx, id)
	return ds.ProjectID, scans, err
}
