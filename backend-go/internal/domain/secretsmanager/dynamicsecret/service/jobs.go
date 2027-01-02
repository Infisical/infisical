package service

import (
	"context"
	"fmt"
	"math/rand/v2"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/queue"
)

// Spec: backend/src/ee/services/dynamic-secret-lease/dynamic-secret-lease-queue.ts.

const (
	revocationAttempts      = 3
	revocationRetryInterval = 4 * time.Hour
	failureEmailDelay       = 15 * time.Minute
)

// Jobs is the job queue the revocation jobs run on.
type Jobs interface {
	Enqueue(ctx context.Context, q queue.Name, jobName string, payload any, opts queue.JobOptions) error
	StopJobByID(ctx context.Context, q queue.Name, jobID string) error
}

// RevocationQueue schedules lease revocations, retries and dynamic secret pruning.
type RevocationQueue struct {
	Jobs            Jobs
	DevelopmentMode bool
}

type revocationPayload struct {
	LeaseID         string `json:"leaseId"`
	DynamicSecretID string `json:"dynamicSecretId"`
	IsRetry         bool   `json:"isRetry,omitempty"`
}

type pruningPayload struct {
	DynamicSecretCfgID string `json:"dynamicSecretCfgId"`
}

type failureEmailPayload struct {
	LeaseID string `json:"leaseId"`
}

func exponential(delay time.Duration) *queue.Backoff {
	return &queue.Backoff{Type: queue.BackoffExponential, Delay: delay}
}

// Schedule revokes the lease at expireAt; the lease ID is the job ID so it can be cancelled.
func (q RevocationQueue) Schedule(ctx context.Context, leaseID, dynamicSecretID uuid.UUID, expireAt time.Time) error {
	return q.Jobs.Enqueue(ctx, queue.QueueDynamicSecretRevocation, queue.JobDynamicSecretRevocation,
		revocationPayload{LeaseID: leaseID.String(), DynamicSecretID: dynamicSecretID.String()},
		queue.JobOptions{
			JobID: leaseID.String(), Delay: max(time.Until(expireAt), 0),
			Attempts: revocationAttempts, Backoff: exponential(time.Minute),
		})
}

// Cancel stops the lease's scheduled revocation.
func (q RevocationQueue) Cancel(ctx context.Context, leaseID uuid.UUID) error {
	return q.Jobs.StopJobByID(ctx, queue.QueueDynamicSecretRevocation, leaseID.String())
}

// CancelRestored stops the revocation a project restore scheduled for the lease.
func (q RevocationQueue) CancelRestored(ctx context.Context, leaseID uuid.UUID) error {
	return q.Jobs.StopJobByID(ctx, queue.QueueDynamicSecretRevocation, leaseID.String()+"-restore")
}

// QueueFailed retries a failed revocation every four hours (±20%).
func (q RevocationQueue) QueueFailed(ctx context.Context, leaseID, dynamicSecretID uuid.UUID) error {
	delay := time.Second
	if !q.DevelopmentMode {
		jitter := 0.8 + rand.Float64()*0.4 //nolint:gosec // retry spreading, not security
		delay = time.Duration(float64(revocationRetryInterval)*jitter) / time.Second * time.Second
	}
	return q.Jobs.Enqueue(ctx, queue.QueueDynamicSecretRevocation, queue.JobDynamicSecretRevocation,
		revocationPayload{LeaseID: leaseID.String(), DynamicSecretID: dynamicSecretID.String(), IsRetry: true},
		queue.JobOptions{JobID: leaseID.String() + "-retry", Attempts: revocationAttempts, Backoff: exponential(delay)})
}

// Prune revokes every lease of a dynamic secret marked deleting, then deletes it.
func (q RevocationQueue) Prune(ctx context.Context, dynamicSecretID uuid.UUID) error {
	return q.Jobs.Enqueue(ctx, queue.QueueDynamicSecretRevocation, queue.JobDynamicSecretPruning,
		pruningPayload{DynamicSecretCfgID: dynamicSecretID.String()},
		queue.JobOptions{
			JobID:    "dynamic-secret-lease-pruning-" + dynamicSecretID.String(),
			Attempts: revocationAttempts, Backoff: exponential(time.Minute),
		})
}

// QueueFailureEmail tells the project admins, after a delay, that a lease could not be revoked.
func (q RevocationQueue) QueueFailureEmail(ctx context.Context, leaseID, dynamicSecretID uuid.UUID) error {
	delay := failureEmailDelay
	if q.DevelopmentMode {
		delay = time.Minute
	}
	return q.Jobs.Enqueue(ctx, queue.QueueDynamicSecretLeaseRevocationFailedEmail, queue.JobDynamicSecretLeaseRevocationFailedEmail,
		failureEmailPayload{LeaseID: leaseID.String()},
		queue.JobOptions{
			JobID: fmt.Sprintf("dynamic-secret-lease-revocation-failure-email-%s-%s", dynamicSecretID, leaseID),
			Delay: delay, Attempts: revocationAttempts, Backoff: exponential(time.Minute),
		})
}
