// Package store persists outbox entries in the event_outbox table.
// Spec: backend/src/domains/platform/events/ce/data-access/outbox-entry-store.ts.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/events/models"
)

// Delivery is one event addressed to one consumer: the unit Insert writes.
type Delivery struct {
	Consumer string
	Event    *models.Event
}

// PendingAge is how long a consumer's oldest undelivered entry has waited.
type PendingAge struct {
	Consumer string
	Age      time.Duration
}

// Store is the outbox's data access. "Due" means pending or retry with its
// backoff passed; the database clock decides, so instances need not agree on time.
type Store interface {
	// Insert writes one entry per delivery, skipping an event the consumer already has.
	Insert(ctx context.Context, deliveries []Delivery) error
	// FindDueConsumers returns which of consumers have due entries.
	FindDueConsumers(ctx context.Context, consumers []string) ([]string, error)
	FindOldestPendingAges(ctx context.Context) ([]PendingAge, error)
	// ClaimBatch takes up to limit due entries for consumer, in write order,
	// under a fresh lock token. Concurrent claimers never share an entry.
	ClaimBatch(ctx context.Context, consumer string, limit int) (*models.Claim, error)
	// ExtendClaim refreshes the lease on the entries the claim still holds.
	ExtendClaim(ctx context.Context, claim *models.Claim) error
	// SaveSettled persists the outcome of each entry the claim still holds and
	// returns how many that was. One statement per distinct outcome: call it in a transaction.
	SaveSettled(ctx context.Context, claim *models.Claim) (int, error)
	// LockStaleClaims returns entries whose claim is older than threshold,
	// oldest first, locked until the transaction ends: call it only inside one.
	LockStaleClaims(ctx context.Context, threshold time.Duration, limit int) ([]*models.Entry, error)
	// SaveExpired persists entries returned by LockStaleClaims after ExpireClaim.
	SaveExpired(ctx context.Context, entries []*models.Entry) error
	// DeleteTerminalOlderThan removes up to batchSize delivered and failed
	// entries last touched before their cutoff and returns how many.
	DeleteTerminalOlderThan(ctx context.Context, deliveredBefore, failedBefore time.Time, batchSize int) (int, error)
}
