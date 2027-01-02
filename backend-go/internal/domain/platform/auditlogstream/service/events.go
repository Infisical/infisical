package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/google/uuid"

	auditlogmodels "github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Spec: backend/src/domains/platform/audit-log-storage/ee/services/stream-events/service.ts and
// services/helpers/stream-flush-queue.ts.

// FlushJob is a stream's flush job payload. Pods read the provider from it and skip a job without
// one, so only add optional fields.
type FlushJob struct {
	StreamID uuid.UUID `json:"streamId"`
	OrgID    uuid.UUID `json:"orgId"`
	Provider string    `json:"provider"`
}

// DebounceCache answers true for the first caller in a stream's window.
type DebounceCache interface {
	Claim(ctx context.Context, streamID uuid.UUID, window time.Duration) (bool, error)
}

// FlushEnqueuer schedules a stream's flush job after delay. A flush already waiting for the stream
// is not an error.
type FlushEnqueuer interface {
	EnqueueFlush(ctx context.Context, job FlushJob, delay time.Duration) error
}

// FlushQueue wakes a stream's flush, at most once per debounce window.
type FlushQueue struct {
	logger   *slog.Logger
	debounce DebounceCache
	queue    FlushEnqueuer
}

func NewFlushQueue(logger *slog.Logger, debounce DebounceCache, queue FlushEnqueuer) *FlushQueue {
	return &FlushQueue{logger: logger, debounce: debounce, queue: queue}
}

// Wake is false when another writer already covered the window, or the enqueue failed. Retry state
// lives on the rows, so a lost wake only delays delivery until the stale claim sweeper runs.
func (q *FlushQueue) Wake(ctx context.Context, job FlushJob) bool {
	first, err := q.debounce.Claim(ctx, job.StreamID, models.FlushDebounce)
	if err == nil && first {
		err = q.queue.EnqueueFlush(ctx, job, models.FlushDebounce)
	}
	if err != nil {
		q.logger.ErrorContext(ctx, "audit-log-stream-outbox: failed to enqueue flush job", slog.Any("error", err),
			slog.String("provider", job.Provider), slog.String("streamId", job.StreamID.String()), slog.String("orgId", job.OrgID.String()))
		return false
	}
	return first
}

// ProjectTypes answers the type of each project, including projects scheduled for deletion, since
// their logs were written while they were live.
type ProjectTypes interface {
	ProjectTypesByID(ctx context.Context, projectIDs []string) (map[string]string, error)
}

type EventsDeps struct {
	Streams  store.Store
	Tx       pgtx.Runner[store.DeliveryStore]
	Projects ProjectTypes
	Flush    *FlushQueue
}

// Events fans stored audit logs and product events out to the org's streams, and wakes a flush for
// each stream that got rows. The outbox insert is idempotent on (stream, payload id), so a retried
// batch is safe.
type Events struct{ deps *EventsDeps }

func NewEvents(deps *EventsDeps) *Events { return &Events{deps: deps} }

func (*Events) Name() string { return "audit-log-stream-outbox" }

// logPayload is an audit log as a stream receives it: the stored row.
type logPayload struct {
	ID            string         `json:"id"`
	Actor         string         `json:"actor"`
	ActorMetadata map[string]any `json:"actorMetadata"`
	IPAddress     *string        `json:"ipAddress"`
	EventType     string         `json:"eventType"`
	EventMetadata map[string]any `json:"eventMetadata"`
	UserAgent     *string        `json:"userAgent"`
	UserAgentType *string        `json:"userAgentType"`
	ProjectID     *string        `json:"projectId"`
	OrgID         string         `json:"orgId"`
	// TS leaves the key out for a log without a project name.
	ProjectName string `json:"projectName,omitempty"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
	ExpiresAt   string `json:"expiresAt"`
}

const jsTimestamp = "2006-01-02T15:04:05.000Z"

func nullIfEmpty(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func payloadOf(log *auditlogmodels.Log) (json.RawMessage, error) {
	return json.Marshal(logPayload{
		ID: log.ID, Actor: log.Actor, ActorMetadata: log.ActorMetadata, IPAddress: nullIfEmpty(log.IPAddress),
		EventType: log.EventType, EventMetadata: log.EventMetadata, UserAgent: nullIfEmpty(log.UserAgent),
		UserAgentType: nullIfEmpty(log.UserAgentType), ProjectID: nullIfEmpty(log.ProjectID), OrgID: log.OrgID,
		ProjectName: log.ProjectName, CreatedAt: log.CreatedAt.UTC().Format(jsTimestamp),
		UpdatedAt: log.UpdatedAt.UTC().Format(jsTimestamp), ExpiresAt: log.ExpiresAt.UTC().Format(jsTimestamp),
	})
}

// Deliver queues each log for every stream of its organization whose filters match it.
func (e *Events) Deliver(ctx context.Context, logs []*auditlogmodels.Log) error {
	logsByOrg := map[uuid.UUID][]*auditlogmodels.Log{}
	var orgIDs []uuid.UUID
	for _, log := range logs {
		orgID, err := uuid.Parse(log.OrgID)
		if err != nil {
			continue
		}
		if _, seen := logsByOrg[orgID]; !seen {
			orgIDs = append(orgIDs, orgID)
		}
		logsByOrg[orgID] = append(logsByOrg[orgID], log)
	}
	if len(orgIDs) == 0 {
		return nil
	}
	streams, err := e.deps.Streams.ListByOrgIDs(ctx, orgIDs, pgtx.Replica)
	if err != nil {
		return err
	}
	projectTypes, err := e.projectTypes(ctx, streams, logs)
	if err != nil {
		return err
	}

	var deliveries []store.NewDelivery
	var toFlush []FlushJob
	for _, stream := range streams {
		matched := false
		for _, log := range logsByOrg[stream.OrgID()] {
			if !stream.Filters().Matches(models.ProductOf(log.ProjectID, projectTypes)) {
				continue
			}
			eventID, err := uuid.Parse(log.ID)
			if err != nil {
				continue
			}
			payload, err := payloadOf(log)
			if err != nil {
				return err
			}
			deliveries = append(deliveries, store.NewDelivery{StreamID: stream.ID(), OrgID: stream.OrgID(), EventID: eventID, Payload: payload})
			matched = true
		}
		if matched {
			toFlush = append(toFlush, FlushJob{StreamID: stream.ID(), OrgID: stream.OrgID(), Provider: string(stream.Provider())})
		}
	}
	if len(deliveries) == 0 {
		return nil
	}
	if err := e.insert(ctx, deliveries); err != nil {
		return err
	}
	e.wake(ctx, toFlush)
	return nil
}

// ActivityTarget is a stream that receives session activity, with what it receives of it.
type ActivityTarget struct {
	FlushJob
	IncludeOutput bool
}

// ListActivityTargets lists the org's streams that receive session activity, read from the primary
// so a stream just turned on is seen.
func (e *Events) ListActivityTargets(ctx context.Context, orgID uuid.UUID) ([]ActivityTarget, error) {
	streams, err := e.deps.Streams.ListByOrg(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	var targets []ActivityTarget
	for _, stream := range streams {
		if activity := stream.Filters().SessionActivity(); activity != nil {
			targets = append(targets, ActivityTarget{
				FlushJob:      FlushJob{StreamID: stream.ID(), OrgID: stream.OrgID(), Provider: string(stream.Provider())},
				IncludeOutput: activity.IncludeOutput,
			})
		}
	}
	return targets, nil
}

// EventRow is one product event for one stream.
type EventRow struct {
	FlushJob
	EventID uuid.UUID
	Payload json.RawMessage
}

// EnqueueStreamEvents queues each payload for its stream. Idempotent on (stream, payload id).
func (e *Events) EnqueueStreamEvents(ctx context.Context, rows []EventRow) error {
	if len(rows) == 0 {
		return nil
	}
	deliveries := make([]store.NewDelivery, 0, len(rows))
	var toFlush []FlushJob
	seen := map[uuid.UUID]bool{}
	for _, row := range rows {
		deliveries = append(deliveries, store.NewDelivery{StreamID: row.StreamID, OrgID: row.OrgID, EventID: row.EventID, Payload: row.Payload})
		if !seen[row.StreamID] {
			seen[row.StreamID] = true
			toFlush = append(toFlush, row.FlushJob)
		}
	}
	if err := e.insert(ctx, deliveries); err != nil {
		return err
	}
	e.wake(ctx, toFlush)
	return nil
}

// Only when some stream filters by product: most do not, and the lookup costs a query.
func (e *Events) projectTypes(ctx context.Context, streams []*models.Stream, logs []*auditlogmodels.Log) (map[string]string, error) {
	filtered := false
	for _, stream := range streams {
		filtered = filtered || stream.Filters().HasProductFilter()
	}
	if !filtered {
		return nil, nil
	}
	var projectIDs []string
	seen := map[string]bool{}
	for _, log := range logs {
		if log.OrgID != "" && log.ProjectID != "" && !seen[log.ProjectID] {
			seen[log.ProjectID] = true
			projectIDs = append(projectIDs, log.ProjectID)
		}
	}
	if len(projectIDs) == 0 {
		return nil, nil
	}
	return e.deps.Projects.ProjectTypesByID(ctx, projectIDs)
}

func (e *Events) insert(ctx context.Context, deliveries []store.NewDelivery) error {
	return e.deps.Tx.Run(ctx, func(ctx context.Context, outbox store.DeliveryStore, _ *pgtx.Tx) error {
		return outbox.InsertMany(ctx, deliveries)
	})
}

// A failed wake is not an error: the rows are stored, and the stale claim sweeper wakes overdue
// streams.
func (e *Events) wake(ctx context.Context, jobs []FlushJob) {
	for _, job := range jobs {
		e.deps.Flush.Wake(ctx, job)
	}
}
