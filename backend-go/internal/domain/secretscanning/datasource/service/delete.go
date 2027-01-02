package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	deletePlanRestriction = "Failed to delete Secret Scanning Data Source due to plan restriction. Upgrade plan to enable Secret Scanning."
	lockConflict          = "This data source is being changed by another request. Wait a moment and try again."
	detachBatchSize       = 1000
)

func (s *Service) withDataSourceLock(ctx context.Context, id uuid.UUID, fn func() error) error {
	release, err := s.deps.Locks.LockDataSource(ctx, id)
	if err != nil {
		return errutil.Conflict(lockConflict)
	}
	defer release(ctx)
	return fn()
}

// detachInBatches runs before a delete's transaction, so a large delete never holds the project lock every scan
// saving findings waits on for all of its findings at once; the delete's own detach then only takes what scans
// saved since.
func (s *Service) detachInBatches(ctx context.Context, projectID string, scope models.DetachScope) error {
	for {
		var detached int
		err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
			var err error
			detached, err = st.DetachFindings(ctx, projectID, scope, detachBatchSize)
			return err
		})
		if err != nil || detached < detachBatchSize {
			return err
		}
	}
}

// Delete returns the data source as it was before the delete.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, typ models.Type, id uuid.UUID) (*models.DataSource, error) {
	var deleted *models.DataSource
	err := s.withDataSourceLock(ctx, id, func() error {
		ds, err := s.access(ctx, actor, typ, id, deletePlanRestriction, ActionDelete)
		if err != nil {
			return err
		}
		if ds.TeardownCallsProvider() {
			// TODO(port): secret-scanning provider clients (GitLab and Bitbucket webhook teardown).
			return errutil.NotImplemented("Deleting a %s Data Source with a webhook is not supported yet", typ.DisplayName())
		}
		scope := models.DetachScope{DataSourceID: &id}
		if err := s.detachInBatches(ctx, ds.ProjectID, scope); err != nil {
			return err
		}
		err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
			if _, err := st.DetachFindings(ctx, ds.ProjectID, scope, 0); err != nil {
				return err
			}
			if err := s.deps.Alerts.DeleteForDataSource(ctx, tx, id); err != nil {
				return err
			}
			return st.DeleteDataSource(ctx, id)
		})
		deleted = ds
		return err
	})
	if err != nil {
		return nil, err
	}
	return deleted, nil
}

type RemovedResource struct {
	Resource       models.Resource
	ProjectID      string
	DataSourceName string
}

// RemoveResource has no plan check, as in TS.
func (s *Service) RemoveResource(ctx context.Context, actor *auth.Identity, typ models.Type, dataSourceID, resourceID uuid.UUID) (*RemovedResource, error) {
	var removed *RemovedResource
	err := s.withDataSourceLock(ctx, dataSourceID, func() error {
		ds, err := s.access(ctx, actor, typ, dataSourceID, "", ActionEdit)
		if err != nil {
			return err
		}
		resource, err := s.deps.Store.FindResource(ctx, dataSourceID, resourceID)
		if err != nil {
			return err
		}
		if resource == nil {
			return errutil.NotFound("Could not find Secret Scanning Resource with ID %q for Data Source with ID %q", resourceID, dataSourceID)
		}
		if ds.ResourceRemovalCallsProvider() {
			// TODO(port): secret-scanning provider clients (GitLab webhook update).
			return errutil.NotImplemented("Removing a resource from a %s Data Source with a webhook is not supported yet", typ.DisplayName())
		}
		scope := models.DetachScope{ResourceIDs: []uuid.UUID{resourceID}}
		if err := s.detachInBatches(ctx, ds.ProjectID, scope); err != nil {
			return err
		}
		err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
			if _, err := st.DetachFindings(ctx, ds.ProjectID, scope, 0); err != nil {
				return err
			}
			return st.DeleteResource(ctx, resourceID)
		})
		removed = &RemovedResource{Resource: *resource, ProjectID: ds.ProjectID, DataSourceName: ds.Name}
		return err
	})
	if err != nil {
		return nil, err
	}
	return removed, nil
}
