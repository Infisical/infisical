// Package store persists legacy integrations in the integrations table.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/secretsmanager/integration/models"
)

type Store interface {
	// FindByID returns the integration with its environment, or nil when absent.
	FindByID(ctx context.Context, id string) (*models.Integration, error)
	// SaveTarget writes the source environment, secret path and provider settings of in.
	SaveTarget(ctx context.Context, in *models.Integration) (*models.Integration, error)
	// Delete removes the integration and returns it, or nil when absent.
	Delete(ctx context.Context, id string) (*models.Integration, error)
}
