// Package store persists certificate requests in the partitioned certificate_requests table.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certrequest/models"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type SortColumn string

const (
	SortCreatedAt  SortColumn = "createdAt"
	SortUpdatedAt  SortColumn = "updatedAt"
	SortStatus     SortColumn = "status"
	SortCommonName SortColumn = "commonName"
)

// ParseSort falls back to createdAt for any column the list cannot be ordered by.
func ParseSort(s string) SortColumn {
	switch c := SortColumn(s); c {
	case SortCreatedAt, SortUpdatedAt, SortStatus, SortCommonName:
		return c
	}
	return SortCreatedAt
}

type MetadataFilter struct {
	Key   string
	Value *string
}

type ListQuery struct {
	ProjectID     string
	Offset        int
	Limit         int
	Search        string
	Status        *models.Status
	FromDate      *time.Time
	ToDate        *time.Time
	ProfileIDs    []uuid.UUID
	ApplicationID *uuid.UUID
	Metadata      []MetadataFilter
	SortBy        SortColumn
	Ascending     bool
	Permission    sqlfilter.PermissionRules
}

type Store interface {
	Create(ctx context.Context, r *models.Request) error
	// FindByID reads from the primary: a caller may look up a request it has just written.
	FindByID(ctx context.Context, id uuid.UUID) (*models.Request, error)
	ListMetadata(ctx context.Context, id uuid.UUID) ([]models.MetadataEntry, error)
	List(ctx context.Context, q ListQuery) ([]*models.Request, error)
	Count(ctx context.Context, q ListQuery) (int, error)
	// FailIfIn moves a request still in one of from to failed with message, clearing its pending message and
	// private key copy; nil when it had already left those statuses.
	FailIfIn(ctx context.Context, id uuid.UUID, from []models.Status, message string) (*models.Request, error)
}
