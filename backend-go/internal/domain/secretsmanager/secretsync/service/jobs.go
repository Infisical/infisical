package service

import (
	"context"
	"github.com/infisical/api/internal/platform/pg/pgtx"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const triggerPlanMessage = "Failed to trigger secret sync due to plan restriction. Upgrade plan to access enterprise secret syncs."

func syncNotFound(d models.Destination, id uuid.UUID) error {
	return errutil.NotFound("Could not find %s Sync with ID \"%s\"", d.Name(), id)
}

// assertCanStartJob refuses a job for a sync whose source folder is gone or that is already
// running one.
func (s *Service) assertCanStartJob(ctx context.Context, sync *models.SecretSync) error {
	if !sync.HasSource() {
		return errutil.BadRequest("Invalid source configuration: folder no longer exists. Please configure a valid source and try again.")
	}
	locked, err := s.deps.Jobs.IsLocked(ctx, sync.ID())
	if err != nil {
		return err
	}
	if locked {
		return errutil.BadRequest("A job for this sync is already in progress. Please try again shortly.")
	}
	return nil
}

// loadForJob runs the checks every manual job trigger shares, in the TS order.
func (s *Service) loadForJob(ctx context.Context, actor *auth.Identity, d models.Destination, id uuid.UUID, action Action) (*models.SecretSync, error) {
	sync, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if sync == nil {
		return nil, syncNotFound(d, id)
	}
	if err := s.enterpriseCheck(ctx, sync.Destination(), actor.OrgID, triggerPlanMessage); err != nil {
		return nil, err
	}
	if _, err := s.assert(ctx, actor, sync.ProjectID(), action, subjectOf(sync)); err != nil {
		return nil, err
	}
	if !sync.IsFor(d) {
		return nil, notConfiguredFor(sync.ID(), d)
	}
	if err := s.assertCanStartJob(ctx, sync); err != nil {
		return nil, err
	}
	return sync, nil
}

func (s *Service) TriggerSync(ctx context.Context, actor *auth.Identity, d models.Destination, id uuid.UUID) (*models.SecretSync, error) {
	sync, err := s.loadForJob(ctx, actor, d, id, ActionSyncSecrets)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Jobs.QueueSync(ctx, id); err != nil {
		return nil, err
	}
	sync.MarkSyncPending()
	return s.deps.Store.Save(ctx, sync)
}

func (s *Service) TriggerImport(ctx context.Context, actor *auth.Identity, d models.Destination, id uuid.UUID, behavior models.ImportBehavior) (*models.SecretSync, error) {
	if !d.Info().CanImportSecrets {
		return nil, errutil.BadRequest("%s does not support importing secrets.", d.Name())
	}
	sync, err := s.loadForJob(ctx, actor, d, id, ActionImportSecrets)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Jobs.QueueImport(ctx, id, behavior); err != nil {
		return nil, err
	}
	sync.MarkImportPending()
	return s.deps.Store.Save(ctx, sync)
}

func (s *Service) TriggerRemove(ctx context.Context, actor *auth.Identity, d models.Destination, id uuid.UUID) (*models.SecretSync, error) {
	sync, err := s.loadForJob(ctx, actor, d, id, ActionRemoveSecrets)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Jobs.QueueRemove(ctx, id, false); err != nil {
		return nil, err
	}
	sync.MarkRemovePending()
	return s.deps.Store.Save(ctx, sync)
}

// Delete removes a sync. With removeSecrets the row stays until the queued remove job has
// cleared the destination, and the job deletes it.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, d models.Destination, id uuid.UUID, removeSecrets bool) (*models.SecretSync, error) {
	sync, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if sync == nil {
		return nil, syncNotFound(d, id)
	}
	perm, err := s.assert(ctx, actor, sync.ProjectID(), ActionDelete, subjectOf(sync))
	if err != nil {
		return nil, err
	}
	if !sync.IsFor(d) {
		return nil, notConfiguredFor(sync.ID(), d)
	}
	if removeSecrets {
		if !perm.CanSync(ActionRemoveSecrets, subjectOf(sync)) {
			return nil, forbidden(ActionRemoveSecrets)
		}
		if err := s.assertCanStartJob(ctx, sync); err != nil {
			return nil, err
		}
		if err := s.deps.Jobs.QueueRemove(ctx, id, true); err != nil {
			return nil, err
		}
		sync.MarkRemovePending()
		return s.deps.Store.Save(ctx, sync)
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := s.deps.Alerts.DeleteForSync(ctx, tx, id); err != nil {
			return err
		}
		return st.Syncs.Delete(ctx, id)
	})
	if err != nil {
		return nil, err
	}
	return sync, nil
}
