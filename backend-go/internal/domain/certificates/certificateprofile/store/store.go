package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificateprofile/models"
)

type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Profile, error)
	FindBySlug(ctx context.Context, projectID, slug string) (*models.Profile, error)
	FindDetails(ctx context.Context, id uuid.UUID) (*models.Details, error)
	// Delete removes the profile and returns it as it was, or nil when it did not exist.
	Delete(ctx context.Context, id uuid.UUID) (*models.Profile, error)
}
