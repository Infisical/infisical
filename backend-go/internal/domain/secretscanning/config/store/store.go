// Package store persists Secret Scanning configs, one per project.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/secretscanning/config/models"
)

type Store interface {
	FindByProjectID(ctx context.Context, projectID string) (*models.Config, error)
	// Upsert creates the project's config or replaces its content.
	Upsert(ctx context.Context, projectID string, content *string) (*models.Config, error)
}
