package service

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/queue"
)

// HandleRevocationJob runs a job of the dynamic secret revocation queue.
func (s *Service) HandleRevocationJob(ctx context.Context, job *queue.Job) error {
	isFinalAttempt := job.AttemptsMade+1 >= job.MaxAttempts
	switch job.Name {
	case queue.JobDynamicSecretRevocation:
		var p revocationPayload
		if err := job.Decode(&p); err != nil {
			return err
		}
		leaseID, err := uuid.Parse(p.LeaseID)
		if err != nil {
			return fmt.Errorf("dynamic secret revocation job: %w", err)
		}
		dynamicSecretID, _ := uuid.Parse(p.DynamicSecretID)
		revokeErr := s.revokeExpired(ctx, leaseID)
		if revokeErr != nil {
			s.revocationFailed(ctx, leaseID, dynamicSecretID, p.IsRetry, isFinalAttempt, revokeErr)
		}
		return revokeErr
	case queue.JobDynamicSecretPruning:
		var p pruningPayload
		if err := job.Decode(&p); err != nil {
			return err
		}
		id, err := uuid.Parse(p.DynamicSecretCfgID)
		if err != nil {
			return fmt.Errorf("dynamic secret pruning job: %w", err)
		}
		pruneErr := s.prune(ctx, id)
		if pruneErr != nil {
			s.pruningFailed(ctx, id, pruneErr)
		}
		return pruneErr
	default:
		return fmt.Errorf("dynamic secret revocation queue: unknown job %q", job.Name)
	}
}

// revokeExpired revokes an expired lease upstream and deletes it. A lease or folder already gone is done.
func (s *Service) revokeExpired(ctx context.Context, leaseID uuid.UUID) error {
	lease, err := s.deps.Store.FindLease(ctx, leaseID)
	if err != nil || lease == nil {
		return err
	}
	ds, err := s.deps.Store.FindByID(ctx, lease.DynamicSecretID())
	if err != nil || ds == nil {
		return err
	}
	folder, err := s.deps.Folders.FindByID(ctx, ds.FolderID())
	if err != nil || folder == nil {
		return err
	}
	if err := s.revokeUpstream(ctx, folder.ProjectID, ds, lease); err != nil {
		return err
	}
	if _, err := s.deps.Store.DeleteLease(ctx, lease.ID()); err != nil {
		return err
	}
	s.recordRevocationResult(ctx, ds, true)
	return nil
}

// revocationFailed records a failed revocation: after the scheduled attempts run out it queues the
// slow retries, and after those run out it gives up and emails the project admins.
func (s *Service) revocationFailed(ctx context.Context, leaseID, dynamicSecretID uuid.UUID, isRetry, isFinalAttempt bool, cause error) {
	s.logger.ErrorContext(ctx, "Failed to revoke dynamic secret lease", "leaseId", leaseID, "error", cause)
	if !isRetry && isFinalAttempt {
		if ds, err := s.deps.Store.FindByID(ctx, dynamicSecretID); err == nil && ds != nil {
			s.recordRevocationResult(ctx, ds, false)
		}
		if err := s.deps.Revocations.QueueFailed(ctx, leaseID, dynamicSecretID); err != nil {
			s.logger.ErrorContext(ctx, "Failed to queue dynamic secret lease revocation retry", "leaseId", leaseID, "error", err)
		}
	}
	if lease, err := s.deps.Store.FindLease(ctx, leaseID); err == nil && lease != nil {
		lease.MarkRevocationFailed(truncateDetails(cause.Error()) + " - Retrying automatically")
		if _, err := s.deps.Store.SaveLease(ctx, lease); err != nil {
			s.logger.ErrorContext(ctx, "Failed to mark dynamic secret lease as failed to revoke", "leaseId", leaseID, "error", err)
		}
	}
	if isRetry && isFinalAttempt {
		err := errors.Join(
			s.deps.Revocations.Cancel(ctx, leaseID),
			s.deps.Revocations.QueueFailureEmail(ctx, leaseID, dynamicSecretID),
		)
		if err != nil {
			s.logger.ErrorContext(ctx, "Failed to give up on dynamic secret lease revocation", "leaseId", leaseID, "error", err)
		}
	}
}

// prune revokes every lease of a dynamic secret being deleted, then deletes it.
func (s *Service) prune(ctx context.Context, dynamicSecretID uuid.UUID) error {
	ds, err := s.deps.Store.FindByID(ctx, dynamicSecretID)
	if err != nil || ds == nil || !ds.IsDeleting() {
		return err
	}
	folder, err := s.deps.Folders.FindByID(ctx, ds.FolderID())
	if err != nil {
		return err
	}
	if folder == nil {
		return fmt.Errorf("folder %s of dynamic secret %s not found", ds.FolderID(), ds.ID())
	}
	leases, err := s.deps.Store.ListLeases(ctx, ds.ID())
	if err != nil {
		return err
	}
	// Cancelling is best effort: a lease whose scheduled job survives is revoked here anyway, and
	// stopping partway would leave the leases whose job was already removed unrevoked.
	for _, lease := range leases {
		if err := s.deps.Revocations.Cancel(ctx, lease.ID()); err != nil {
			s.logger.WarnContext(ctx, "Failed to cancel scheduled revocation while pruning", "leaseId", lease.ID(), "error", err)
		}
	}
	var errs []error
	for _, lease := range leases {
		errs = append(errs, s.revokeUpstream(ctx, folder.ProjectID, ds, lease))
	}
	if err := errors.Join(errs...); err != nil {
		return err
	}
	_, err = s.deps.Store.Delete(ctx, ds.ID())
	return err
}

func (s *Service) pruningFailed(ctx context.Context, dynamicSecretID uuid.UUID, cause error) {
	s.logger.ErrorContext(ctx, "Failed to delete dynamic secret", "dynamicSecretId", dynamicSecretID, "error", cause)
	ds, err := s.deps.Store.FindByID(ctx, dynamicSecretID)
	if err != nil || ds == nil {
		return
	}
	ds.MarkDeletionFailed(cause.Error())
	if _, err := s.deps.Store.Save(ctx, ds); err != nil {
		s.logger.ErrorContext(ctx, "Failed to mark dynamic secret deletion failed", "dynamicSecretId", dynamicSecretID, "error", err)
	}
}
