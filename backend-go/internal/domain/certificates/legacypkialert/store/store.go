package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/legacypkialert/models"
)

type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Alert, error)
	Create(ctx context.Context, a models.Alert) (*models.Alert, error)
	Update(ctx context.Context, id uuid.UUID, c models.Changes) (*models.Alert, error)
	Delete(ctx context.Context, id uuid.UUID) (*models.Alert, error)
}
