package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectkey/models"
)

type Store interface {
	Create(ctx context.Context, key *models.Key) error
	FindLatest(ctx context.Context, projectID string, receiverID uuid.UUID) (*models.Key, error)
	DeleteForReceiversInOrgs(ctx context.Context, receiverIDs, orgIDs []uuid.UUID) error
}
