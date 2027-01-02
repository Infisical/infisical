package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/trustedip/models"
)

type Store interface {
	List(ctx context.Context, project string) ([]models.Entry, error)
	Count(ctx context.Context, project string) (int, error)
	Create(ctx context.Context, project string, address models.Address, comment string, active bool) (*models.Entry, error)
	Update(ctx context.Context, project, id string, address models.Address, comment string) (*models.Entry, error)
	Delete(ctx context.Context, project, id string) (*models.Entry, error)
}
