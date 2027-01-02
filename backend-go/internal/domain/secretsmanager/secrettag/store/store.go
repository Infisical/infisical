// Package store defines persistence for secret tags and its Postgres implementation.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/models"
)

// Store is the persistence contract. Every implementation (Postgres, the
// in-memory fake) must pass secrettagtest.RunStoreContract.
//
// Lookups return (nil, nil) when nothing matches; the service decides whether
// that is a NotFound.
type Store interface {
	Create(ctx context.Context, tag *models.Tag) (*models.Tag, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Tag, error)
	FindBySlug(ctx context.Context, projectID, slug string) (*models.Tag, error)
	// ListByProject returns tags ordered by creation time, oldest first.
	ListByProject(ctx context.Context, projectID string) ([]*models.Tag, error)
	CountByProject(ctx context.Context, projectID string) (int, error)
	// Save writes the tag's slug and color and returns it as stored.
	Save(ctx context.Context, tag *models.Tag) (*models.Tag, error)
	Delete(ctx context.Context, id uuid.UUID) (*models.Tag, error)
}
