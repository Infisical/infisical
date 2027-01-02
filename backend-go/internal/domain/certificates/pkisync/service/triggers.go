package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/queue"
)

// TriggerSync marks the sync pending and queues a sync of its certificates.
func (s *Service) TriggerSync(ctx context.Context, actor *auth.Identity, syncID uuid.UUID) (string, error) {
	sync, err := s.findSync(ctx, syncID)
	if err != nil {
		return "", err
	}
	if err := s.assertSync(ctx, actor, sync, ActionSyncCertificates); err != nil {
		return "", err
	}
	if err := s.deps.Store.MarkSyncPending(ctx, syncID); err != nil {
		return "", err
	}
	if err := s.deps.Queue.Enqueue(ctx, queue.QueuePkiSync, queue.JobPkiSyncSyncCertificates,
		SyncCertificatesJob{SyncID: syncID.String()}, syncJobOptions()); err != nil {
		return "", err
	}
	return "PKI sync job added to queue successfully", nil
}

// TriggerImport queues an import of the certificates at the sync's destination.
func (s *Service) TriggerImport(ctx context.Context, actor *auth.Identity, syncID uuid.UUID) (string, error) {
	sync, err := s.findSync(ctx, syncID)
	if err != nil {
		return "", err
	}
	if option, ok := models.OptionFor(sync.Destination); !ok || !option.CanImportCertificates {
		return "", errutil.BadRequest("Certificate import is not supported for %s PKI sync destination", sync.Destination)
	}
	if err := s.assertSync(ctx, actor, sync, ActionImportCertificates); err != nil {
		return "", err
	}
	if err := s.deps.Queue.Enqueue(ctx, queue.QueuePkiSync, queue.JobPkiSyncImportCertificates,
		SyncCertificatesJob{SyncID: syncID.String()}, syncJobOptions()); err != nil {
		return "", err
	}
	return "PKI sync import job added to queue successfully", nil
}

// TriggerRemove queues a removal of the sync's certificates from its destination.
func (s *Service) TriggerRemove(ctx context.Context, actor *auth.Identity, syncID uuid.UUID) (string, error) {
	sync, err := s.findSync(ctx, syncID)
	if err != nil {
		return "", err
	}
	if option, ok := models.OptionFor(sync.Destination); !ok || !option.CanRemoveCertificates {
		return "", errutil.BadRequest("Certificate removal is not supported for %s PKI sync destination", sync.Destination)
	}
	if err := s.assertSync(ctx, actor, sync, ActionRemoveCertificates); err != nil {
		return "", err
	}
	if err := s.deps.Queue.Enqueue(ctx, queue.QueuePkiSync, queue.JobPkiSyncRemoveCertificates,
		RemoveCertificatesJob{SyncID: syncID.String()}, syncJobOptions()); err != nil {
		return "", err
	}
	return "PKI sync remove job added to queue successfully", nil
}
