package service

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Alerts is the alerting domain's part of deleting a sync: its alerts are read and deleted in the sync's
// transaction so a concurrent alert edit commits first and its condition is what decides.
type Alerts interface {
	ListForUpdate(ctx context.Context, tx *pgtx.Tx, resourceType, projectID string) ([]models.AlertCondition, error)
	DeleteByIDs(ctx context.Context, tx *pgtx.Tx, ids []string) error
}

// Delete removes a sync, its certificate links, and the alerts left watching nothing without it.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Sync, error) {
	sync, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if sync == nil {
		return nil, errutil.NotFound("PKI sync not found")
	}
	if err := s.assertSync(ctx, actor, sync, ActionDelete); err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Syncs.LockProjectDeletes(ctx, sync.ProjectID); err != nil {
			return err
		}
		deleted, err := st.Syncs.Delete(ctx, id)
		if err != nil {
			return err
		}
		if !deleted {
			return errutil.NotFound("Certificate sync not found")
		}
		return s.deleteOrphanedAlerts(ctx, st, tx, sync)
	})
	if err != nil {
		return nil, err
	}
	return sync, nil
}

func (s *Service) deleteOrphanedAlerts(ctx context.Context, st Stores, tx *pgtx.Tx, sync *models.Sync) error {
	liveSyncs := func(alerts []models.AlertCondition) ([]*models.Sync, error) {
		candidates := models.OtherSyncIDs(alerts, sync.ID)
		if len(candidates) == 0 {
			return nil, nil
		}
		ids := make([]uuid.UUID, 0, len(candidates))
		for _, c := range candidates {
			ids = append(ids, uuid.MustParse(strings.ToLower(c)))
		}
		return st.Syncs.List(ctx, store.ListFilter{ProjectID: sync.ProjectID, IDs: ids})
	}

	syncAlerts, err := s.deps.Alerts.ListForUpdate(ctx, tx, models.SyncAlertResourceType, sync.ProjectID)
	if err != nil {
		return err
	}
	live, err := liveSyncs(syncAlerts)
	if err != nil {
		return err
	}
	if orphaned := models.SyncAlertsOrphanedBy(syncAlerts, sync.ID, live); len(orphaned) > 0 {
		if err := s.deps.Alerts.DeleteByIDs(ctx, tx, orphaned); err != nil {
			return err
		}
	}

	appAlerts, err := s.deps.Alerts.ListForUpdate(ctx, tx, models.ApplicationAlertResourceType, sync.ProjectID)
	if err != nil {
		return err
	}
	if live, err = liveSyncs(appAlerts); err != nil {
		return err
	}
	if orphaned := models.ApplicationAlertsTargetingOnly(appAlerts, sync.ID, live); len(orphaned) > 0 {
		return s.deps.Alerts.DeleteByIDs(ctx, tx, orphaned)
	}
	return nil
}
