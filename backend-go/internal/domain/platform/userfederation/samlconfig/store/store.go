// Package store reads and writes saml_configs.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Store interface {
	// The Find methods return (nil, nil) when there is no such config.
	FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Config, error)
	FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error)
	FindActiveByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error)
	// Insert refuses with AlreadyExists when the org has a config.
	Insert(ctx context.Context, config *models.Config) (*models.Config, error)
	// SaveConfiguration writes what an admin sets, and clears the last use when the change reset
	// it. It returns (nil, nil) when the config is gone.
	SaveConfiguration(ctx context.Context, config *models.Config) (*models.Config, error)
	SaveLastUsed(ctx context.Context, config *models.Config) error
	// Delete returns the deleted config, or (nil, nil) when there was none.
	Delete(ctx context.Context, id uuid.UUID) (*models.Config, error)
}

// AlreadyExists is the refusal for an org that has a config.
func AlreadyExists(orgID uuid.UUID) error {
	return errutil.Conflict("A SAML configuration already exists for organization with ID '%s'.", orgID)
}
