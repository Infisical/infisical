package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
)

type UsageQuery struct {
	TargetProjectID, SourceProjectSlug, SourceEnvironmentSlug, SourcePath string
	SourceEnvironmentID                                                   uuid.UUID
}

type Store interface {
	Find(ctx context.Context, id uuid.UUID) (*models.Grant, error)
	Exists(ctx context.Context, grant *models.Grant) (bool, error)
	Create(ctx context.Context, grant *models.Grant) (*models.Grant, error)
	Delete(ctx context.Context, id uuid.UUID) (*models.Grant, error)
	ListOutgoing(ctx context.Context, projectID string) ([]models.Listing, error)
	ListIncoming(ctx context.Context, projectID string) ([]models.Listing, error)
	CountUsage(ctx context.Context, query UsageQuery) (models.Usage, error)
}
