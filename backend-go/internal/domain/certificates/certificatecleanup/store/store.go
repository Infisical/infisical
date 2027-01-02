package store

import (
	"context"

	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/models"
)

type Store interface {
	FindByProjectID(ctx context.Context, projectID string) (*models.Config, error)
	// FindByProjectIDForUpdate reads the configuration from the primary, locking it for the transaction.
	FindByProjectIDForUpdate(ctx context.Context, projectID string) (*models.Config, error)
	Create(ctx context.Context, c *models.Config) (*models.Config, error)
	// UpdateSettings writes the enabled flag, retention and sync rule; updatedAt is set by the table trigger.
	UpdateSettings(ctx context.Context, c *models.Config) (*models.Config, error)
}
