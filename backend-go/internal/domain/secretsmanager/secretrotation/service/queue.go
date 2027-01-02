package service

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Notifier tells project admins that a scheduled rotation failed.
type Notifier interface {
	// ProjectAdmins returns nil when the project no longer exists.
	ProjectAdmins(ctx context.Context, projectID string) (*ProjectAdmins, error)
	NotifyRotationFailed(ctx context.Context, notifications []FailureNotification) error
}

type ProjectAdmins struct {
	OrgID   uuid.UUID
	UserIDs []uuid.UUID
}

type FailureNotification struct {
	UserID uuid.UUID
	OrgID  uuid.UUID
	Title  string
	Body   string
	Link   string
}

// JobAttempt is where a queued job stands in its retries.
type JobAttempt struct {
	JobID string
	// Number counts from 1.
	Number      int
	MaxAttempts int
}

// RunRotationJob rotates a queued rotation (rotateSecretsFns). A rotation deleted or already rotated
// since it was queued is skipped so retries do not storm.
func (s *Service) RunRotationJob(ctx context.Context, job RotationJob, attempt JobAttempt) error {
	r, err := s.deps.Store.FindByID(ctx, job.RotationID)
	if err != nil {
		return err
	}
	if r == nil {
		s.logger.InfoContext(ctx, "secret rotation not found, skipping queued rotation", "rotationId", job.RotationID, "jobId", attempt.JobID)
		return nil
	}
	if r.ShouldSkipQueuedRun(job.QueuedAt) {
		s.logger.InfoContext(ctx, "secret rotation rotated since queued, skipping", "rotationId", job.RotationID, "jobId", attempt.JobID)
		return nil
	}
	jobID := attempt.JobID
	_, err = s.rotate(ctx, r, rotateOptions{
		jobID: &jobID, manual: job.IsManualRotation, notify: true, finalAttempt: attempt.Number >= attempt.MaxAttempts,
	})
	if err != nil {
		s.logger.ErrorContext(ctx, "failed to rotate secrets", "rotationId", job.RotationID, "jobId", jobID,
			"attempt", attempt.Number, "maxAttempts", attempt.MaxAttempts, "error", err)
	}
	return err
}

// QueueDueRotations queues every rotation due before the next cron run, each at its own time.
func (s *Service) QueueDueRotations(ctx context.Context) error {
	now := s.now()
	rotateBy := s.deps.Clock.NextCronRun(models.RotateAtUTC{})
	due, err := s.deps.Store.ListDue(ctx, rotateBy)
	if err != nil {
		return err
	}
	s.logger.InfoContext(ctx, "queueing secret rotations", "rotateBy", rotateBy, "count", len(due))
	for _, r := range due {
		job := RotationJob{RotationID: r.ID(), QueuedAt: now}
		if s.deps.Clock.TestMode {
			if err := s.RunRotationJob(ctx, job, JobAttempt{JobID: uuid.NewString()}); err != nil {
				return err
			}
			continue
		}
		if err := s.deps.Queue.EnqueueRotation(ctx, job, r.NextRotationAt()); err != nil {
			return err
		}
	}
	return nil
}

// NotifyFailure sends the in-app failure notification to the project's admins.
func (s *Service) NotifyFailure(ctx context.Context, rotation FailedRotation) error {
	admins, err := s.deps.Notifier.ProjectAdmins(ctx, rotation.ProjectID)
	if err != nil {
		return err
	}
	if admins == nil {
		s.logger.InfoContext(ctx, "project deleted, skipping rotation notification", "rotationId", rotation.ID, "projectId", rotation.ProjectID)
		return nil
	}
	typeName := rotation.Type
	if t, ok := models.ParseType(rotation.Type); ok {
		typeName = t.Name()
	}
	link := "/organizations/" + admins.OrgID.String() + "/projects/secret-management/" + rotation.ProjectID + "/overview"
	notifications := make([]FailureNotification, 0, len(admins.UserIDs))
	for _, userID := range admins.UserIDs {
		notifications = append(notifications, FailureNotification{
			UserID: userID, OrgID: admins.OrgID, Title: "Secret Rotation Failed",
			Body: "Your **" + typeName + "** rotation **" + rotation.Name + "** failed to rotate.", Link: link,
		})
	}
	return s.deps.Notifier.NotifyRotationFailed(ctx, notifications)
}

const (
	orphanReapBatchSize  = 500
	maxOrphanReapBatches = 20
)

// ReapOrphanedAlerts deletes the alerts of rotations that no longer exist.
func (s *Service) ReapOrphanedAlerts(ctx context.Context) error {
	var cursor *string
	for reaped := 0; reaped < maxOrphanReapBatches; {
		resourceIDs, err := s.deps.Alerts.ListRotationResourceIDs(ctx, cursor, orphanReapBatchSize)
		if err != nil {
			return err
		}
		if len(resourceIDs) == 0 {
			return nil
		}
		ids := make([]uuid.UUID, 0, len(resourceIDs))
		for _, raw := range resourceIDs {
			if id, err := uuid.Parse(raw); err == nil && id.Version() == 4 {
				ids = append(ids, id)
			}
		}
		existing, err := s.deps.Store.ExistingIDs(ctx, ids)
		if err != nil {
			return err
		}
		var orphaned []string
		for _, raw := range resourceIDs {
			if !existing[strings.ToLower(raw)] {
				orphaned = append(orphaned, raw)
			}
		}
		if len(orphaned) > 0 {
			err := s.deps.Runner.Run(ctx, func(ctx context.Context, _ store.Store, tx *pgtx.Tx) error {
				return s.deps.Alerts.DeleteForResourceIDs(ctx, tx, orphaned)
			})
			if err != nil {
				return err
			}
			reaped++
		}
		if len(resourceIDs) < orphanReapBatchSize {
			return nil
		}
		cursor = &resourceIDs[len(resourceIDs)-1]
	}
	s.logger.WarnContext(ctx, "stopped reaping orphaned secret rotation alerts", "batches", maxOrphanReapBatches)
	return nil
}
