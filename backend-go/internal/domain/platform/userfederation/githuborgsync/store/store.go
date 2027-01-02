// Package store reads and writes github_org_sync_configs.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Store interface {
	// FindByOrgID returns (nil, nil) when the org has no config.
	FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error)
	// Insert refuses, with the message the service uses, when the org already has a config.
	Insert(ctx context.Context, config *models.Config) (*models.Config, error)
	// SaveConfiguration writes the name, state and token. It returns (nil, nil) when the config is gone.
	SaveConfiguration(ctx context.Context, config *models.Config) (*models.Config, error)
	// Delete returns the deleted config, or (nil, nil) when there was none.
	Delete(ctx context.Context, id uuid.UUID) (*models.Config, error)
}
