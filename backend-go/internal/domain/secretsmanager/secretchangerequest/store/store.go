package store

import (
	"context"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/models"
)

type Store interface {
	// Count counts the change requests of a project whose folder, environment and project are not being deleted.
	Count(ctx context.Context, f models.CountFilter) (*models.Counts, error)
}
