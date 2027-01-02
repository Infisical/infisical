package service

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// Bounds each outbox insert transaction.
const activityRowsPerInsert = 5_000

// ActivityTarget is a log stream that receives session activity.
type ActivityTarget struct {
	StreamID      uuid.UUID
	OrgID         uuid.UUID
	Provider      string
	IncludeOutput bool
}

// ActivityStreamEvent is one event queued for one stream.
type ActivityStreamEvent struct {
	Target  ActivityTarget
	EventID uuid.UUID
	Payload map[string]any
}

// ActivityStreams is the log stream outbox session activity is delivered through.
type ActivityStreams interface {
	ListActivityTargets(ctx context.Context, orgID uuid.UUID) ([]ActivityTarget, error)
	EnqueueActivity(ctx context.Context, events []ActivityStreamEvent) error
}

// ActivityExportJob is the queued export of one recorded chunk.
type ActivityExportJob struct {
	OrgID      uuid.UUID `json:"orgId"`
	SessionID  uuid.UUID `json:"sessionId"`
	ChunkIndex int       `json:"chunkIndex"`
}

type ActivityExportQueue interface {
	QueueActivityExport(ctx context.Context, job ActivityExportJob) error
}

// QueueChunkExport queues a stored chunk for export to the org's activity streams. Errors fail the
// upload on purpose, so the gateway re-sends the chunk and this runs again.
func (s *Service) QueueChunkExport(ctx context.Context, orgID, sessionID uuid.UUID, chunkIndex int) error {
	if !s.deps.ActivityExportEnabled {
		return nil
	}
	targets, err := s.deps.ActivityStreams.ListActivityTargets(ctx, orgID)
	if err != nil || len(targets) == 0 {
		return err
	}
	return s.deps.ActivityQueue.QueueActivityExport(ctx, ActivityExportJob{OrgID: orgID, SessionID: sessionID, ChunkIndex: chunkIndex})
}

// ExportChunkActivity runs one export job. After the last attempt fails, streams get a skipped
// event so a SIEM can see the chunk whose activity is never sent.
func (s *Service) ExportChunkActivity(ctx context.Context, job ActivityExportJob, lastAttempt bool) error {
	err := s.exportChunk(ctx, job)
	if err == nil {
		return nil
	}
	s.logger.ErrorContext(ctx, fmt.Sprintf("pam-session-activity: chunk export failed [orgId=%s] [sessionId=%s] [chunkIndex=%d]", job.OrgID, job.SessionID, job.ChunkIndex), "error", err)
	if lastAttempt {
		if reportErr := s.reportFailedExport(ctx, job); reportErr != nil {
			s.logger.ErrorContext(ctx, fmt.Sprintf("pam-session-activity: failed to report a failed chunk export [orgId=%s] [sessionId=%s] [chunkIndex=%d]", job.OrgID, job.SessionID, job.ChunkIndex), "error", reportErr)
		}
	}
	return err
}

func (s *Service) exportChunk(ctx context.Context, job ActivityExportJob) error {
	// Re-read so a stream removed while the job waited gets nothing.
	targets, err := s.deps.ActivityStreams.ListActivityTargets(ctx, job.OrgID)
	if err != nil || len(targets) == 0 {
		return err
	}
	listed, err := s.deps.Store.FindByID(ctx, job.SessionID)
	if err != nil {
		return err
	}
	if listed == nil || len(listed.Session.EncryptedKey()) == 0 {
		// A chunk was just stored, so the key exists and this is replica lag worth retrying.
		return errutil.NotFound("Recording for session %s not found", job.SessionID)
	}
	session := listed.Session
	if models.HasNoActivity(session.AccountType()) {
		return nil
	}
	chunk, err := s.ReadChunkEvents(ctx, session, job.ChunkIndex)
	if err != nil || chunk == nil {
		return err
	}
	at := models.ActivityChunk{Session: session, OrgID: job.OrgID, ChunkIndex: job.ChunkIndex}
	var activity []*models.ActivityEvent
	if chunk.TooLarge {
		activity = []*models.ActivityEvent{models.SkippedActivity(at, models.SkipChunkTooLarge, 0, s.deps.Now())}
	} else {
		events := make([]any, len(chunk.Events))
		for i, raw := range chunk.Events {
			_ = json.Unmarshal(raw, &events[i])
		}
		activity = models.ActivityFromRecording(at, events, s.deps.Now())
	}
	var rows []ActivityStreamEvent
	for _, target := range targets {
		for _, event := range activity {
			if payload := event.ForStream(target.IncludeOutput); payload != nil {
				rows = append(rows, ActivityStreamEvent{Target: target, EventID: event.ID(), Payload: payload})
			}
		}
	}
	for start := 0; start < len(rows); start += activityRowsPerInsert {
		if err := s.deps.ActivityStreams.EnqueueActivity(ctx, rows[start:min(start+activityRowsPerInsert, len(rows))]); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) reportFailedExport(ctx context.Context, job ActivityExportJob) error {
	targets, err := s.deps.ActivityStreams.ListActivityTargets(ctx, job.OrgID)
	if err != nil || len(targets) == 0 {
		return err
	}
	listed, err := s.deps.Store.FindByID(ctx, job.SessionID)
	if err != nil || listed == nil {
		return err
	}
	at := models.ActivityChunk{Session: listed.Session, OrgID: job.OrgID, ChunkIndex: job.ChunkIndex}
	skipped := models.SkippedActivity(at, models.SkipExportFailed, 0, s.deps.Now())
	rows := make([]ActivityStreamEvent, 0, len(targets))
	for _, target := range targets {
		rows = append(rows, ActivityStreamEvent{Target: target, EventID: skipped.ID(), Payload: skipped.ForStream(true)})
	}
	return s.deps.ActivityStreams.EnqueueActivity(ctx, rows)
}
