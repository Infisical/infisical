package service

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/platform/queue"
)

var jobKinds = map[string]models.JobKind{
	queue.JobSecretSyncSyncSecrets:   models.JobSync,
	queue.JobSecretSyncImportSecrets: models.JobImport,
	queue.JobSecretSyncRemoveSecrets: models.JobRemove,
}

// HandleJob runs a queued sync, import or remove job. No destination can be reached from this
// version yet, so every job ends failed with a message saying so, and the sync's status shows it.
// TODO(port): secret-sync-core: run the destination through its provider and update lastSyncResult.
func (s *Service) HandleJob(ctx context.Context, job *queue.Job) error {
	kind, ok := jobKinds[job.Name]
	if !ok {
		return fmt.Errorf("secretsync.HandleJob: unknown job %q", job.Name)
	}
	var payload struct {
		SyncID uuid.UUID `json:"syncId"`
	}
	if err := job.Decode(&payload); err != nil {
		return fmt.Errorf("secretsync.HandleJob(job=%s): %w", job.ID, err)
	}
	sync, err := s.deps.Store.FindByID(ctx, payload.SyncID)
	if err != nil || sync == nil {
		return err
	}
	sync.StartJob(kind, job.ID)
	sync.FinishJob(kind, time.Now(), fmt.Sprintf("%s syncs cannot run in this version of Infisical yet.", sync.Destination().Name()))
	_, err = s.deps.Store.Save(ctx, sync)
	return err
}
