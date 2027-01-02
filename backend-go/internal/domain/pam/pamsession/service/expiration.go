package service

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/queue"
)

// Scheduler queues background jobs.
type Scheduler interface {
	Enqueue(ctx context.Context, queue queue.Name, jobName string, payload any, opts queue.JobOptions) error
}

type expirationJob struct {
	SessionID uuid.UUID `json:"sessionId"`
}

// ScheduleExpiration ends the session when it expires, so a gateway that never reports back cannot keep it live.
func (s *Service) ScheduleExpiration(ctx context.Context, sessionID uuid.UUID, expiresAt time.Time) error {
	delay := max(expiresAt.Sub(s.deps.Now()), 0)
	err := s.deps.Queue.Enqueue(ctx, queue.QueuePamSessionExpiration, queue.JobPamSessionExpiration, expirationJob{SessionID: sessionID},
		queue.JobOptions{JobID: "pam-session-expiration-" + sessionID.String(), Delay: delay})
	if err != nil {
		return errutil.InternalServer("Failed to schedule session expiration").WithErrf("pamsession.ScheduleExpiration(session=%s): %w", sessionID, err)
	}
	s.logger.InfoContext(ctx, fmt.Sprintf("%s: scheduled expiration [sessionId=%s]", queue.QueuePamSessionExpiration, sessionID),
		"sessionId", sessionID, "expiresAt", expiresAt.UTC().Format(time.RFC3339Nano), "delayMs", delay.Milliseconds())
	return nil
}

// HandleExpirationJob ends a session that is still live when its expiration job runs.
func (s *Service) HandleExpirationJob(ctx context.Context, job *queue.Job) error {
	var payload expirationJob
	if err := json.Unmarshal(job.Payload, &payload); err != nil {
		return fmt.Errorf("pamsession.HandleExpirationJob: decode payload: %w", err)
	}
	ended, err := s.Expire(ctx, payload.SessionID)
	if err != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("%s: failed to expire session [sessionId=%s]", queue.QueuePamSessionExpiration, payload.SessionID), "error", err)
		return err
	}
	if ended == nil {
		s.logger.InfoContext(ctx, fmt.Sprintf("%s: session already ended or not found [sessionId=%s]", queue.QueuePamSessionExpiration, payload.SessionID))
	}
	return nil
}

// Expire ends a live session and tells its gateway to cut the tunnel. It returns nil when the session
// had already finished, in which case whoever finished it has already signalled the gateway.
func (s *Service) Expire(ctx context.Context, id uuid.UUID) (*models.Session, error) {
	ended, err := s.deps.Store.End(ctx, id)
	if err != nil || ended == nil {
		return nil, err
	}
	s.logger.InfoContext(ctx, fmt.Sprintf("%s: session expired [sessionId=%s]", queue.QueuePamSessionExpiration, id))
	if gatewayID := ended.GatewayID(); gatewayID != nil {
		in := CancelInput{SessionID: id, GatewayID: *gatewayID, AccountType: ended.AccountType(), ActorEmail: ended.ActorContact()}
		if actor := ended.Actor(); actor != nil {
			in.Actor = *actor
		}
		s.deps.Gateways.CancelSession(ctx, in)
	}
	// TODO(port): telemetry. TS reports a PostHog "PAM session ended" event with endReason "expired".
	return ended, nil
}
