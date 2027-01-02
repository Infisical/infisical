// Package store persists audit log streams in audit_log_streams.
// Spec: backend/src/domains/platform/audit-log-storage/ee/data-access/audit-log-stream-store.ts.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Store reads and writes streams. Lookups return (nil, nil) when the stream is absent.
type Store interface {
	Insert(ctx context.Context, stream *models.Stream) (*models.Stream, error)
	// Update writes the stream's credentials, mode, filters and health; nil when the stream is gone.
	Update(ctx context.Context, stream *models.Stream) (*models.Stream, error)
	// DeleteByID returns the deleted stream; nil when it was already gone.
	DeleteByID(ctx context.Context, id uuid.UUID) (*models.Stream, error)
	// FindByID reads from the primary where a stale read changes the outcome: an update's session
	// activity check, and delivery, which must use the destination and settings saved together.
	FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Stream, error)
	// FindByIDForUpdate locks the row until the transaction ends.
	FindByIDForUpdate(ctx context.Context, id uuid.UUID) (*models.Stream, error)
	ListByOrg(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) ([]*models.Stream, error)
	ListByOrgIDs(ctx context.Context, orgIDs []uuid.UUID, from pgtx.ReadFrom) ([]*models.Stream, error)
	// MarkFailing records a failed delivery. It returns failingSince only on the healthy to failing
	// edge, so a stream that stays down alerts once; otherwise nil, and only the last error of a
	// stream already failing changes.
	MarkFailing(ctx context.Context, id uuid.UUID, errorMessage string) (*time.Time, error)
	// ClearFailing writes nothing to a healthy stream, since it runs after every clean batch.
	ClearFailing(ctx context.Context, id uuid.UUID) error
}
