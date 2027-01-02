package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// NewDelivery is one event to queue for one stream. EventID is the payload's id: the audit log's,
// or a product event's (PAM session activity), which dedups the same way.
type NewDelivery struct {
	StreamID uuid.UUID
	OrgID    uuid.UUID
	EventID  uuid.UUID
	Payload  json.RawMessage
}

// StreamRef names a stream that has work waiting.
type StreamRef struct {
	StreamID uuid.UUID
	OrgID    uuid.UUID
	Provider string
}

// DeliveryStore is the log stream outbox (audit_log_stream_outbox).
type DeliveryStore interface {
	// InsertMany skips a payload the stream already holds, delivered or not. It writes in chunks,
	// so call it in a transaction.
	InsertMany(ctx context.Context, deliveries []NewDelivery) error
	// ClaimBatch marks up to limit of the stream's due deliveries processing, oldest due first.
	// Concurrent claims never share one. It locks, then updates, so call it in a transaction.
	ClaimBatch(ctx context.Context, streamID uuid.UUID, limit int) ([]*models.Delivery, error)
	// SaveOutcomes keeps delivered rows as the dedup guard, makes retries wait out their backoff
	// and deletes dropped rows. One statement per outcome, so call it in a transaction.
	SaveOutcomes(ctx context.Context, deliveries []*models.Delivery) error
	// LockStaleClaims locks deliveries claimed longer ago than threshold until the transaction
	// ends. It sets a statement timeout for the rest of that transaction, so only call it in one.
	LockStaleClaims(ctx context.Context, threshold time.Duration, limit int) ([]*models.Delivery, error)
	// ListStreamsWithOverdueDeliveries lists streams that still exist and have a delivery due.
	ListStreamsWithOverdueDeliveries(ctx context.Context, from pgtx.ReadFrom) ([]StreamRef, error)
	// DeleteDeliveredOlderThan deletes one batch of delivered rows past the retention, by the
	// database clock, and returns how many.
	DeleteDeliveredOlderThan(ctx context.Context, retention time.Duration, batchSize int) (int, error)
	// DeleteOrphanedBatch deletes one batch of a deleted stream's rows under a statement timeout,
	// so call it in a transaction.
	DeleteOrphanedBatch(ctx context.Context, batchSize int) (int, error)
}
