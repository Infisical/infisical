// Package store reads PKI syncs and the certificates linked to them.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
)

// ListFilter narrows a project's syncs. A nil ApplicationID lists syncs of every scope.
type ListFilter struct {
	ProjectID     string
	ApplicationID *uuid.UUID
	IDs           []uuid.UUID
	Destination   *models.Destination
}

type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Sync, error)
	List(ctx context.Context, f ListFilter) ([]*models.Sync, error)
	// ListCertificates pages the live certificates of a sync, default-marked links first, then newest.
	ListCertificates(ctx context.Context, syncID uuid.UUID, offset, limit int) ([]models.SyncedCertificate, int, error)
	// LockProjectDeletes serializes sync deletions in a project for the rest of the transaction.
	LockProjectDeletes(ctx context.Context, projectID string) error
	// Delete removes the sync and, by cascade, its certificate links. It reports whether a row was deleted.
	Delete(ctx context.Context, id uuid.UUID) (bool, error)
}
