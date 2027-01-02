// Package store reads and writes ldap_configs and ldap_group_maps.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Store interface {
	// The Find methods return (nil, nil) when there is no such config.
	FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error)
	FindActiveByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error)
	FindInOrg(ctx context.Context, id, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error)
	// ListActiveOrgIDs returns which of the orgs have an active config.
	ListActiveOrgIDs(ctx context.Context, orgIDs []uuid.UUID, from pgtx.ReadFrom) ([]uuid.UUID, error)
	// Insert refuses with AlreadyExists when the org has a config.
	Insert(ctx context.Context, config *models.Config) (*models.Config, error)
	// SaveConfiguration writes what an admin sets, and clears the last use when the change reset
	// it. It returns (nil, nil) when the config is gone.
	SaveConfiguration(ctx context.Context, config *models.Config) (*models.Config, error)
	SaveLastUsed(ctx context.Context, config *models.Config) error
	// Delete returns the deleted config, or (nil, nil) when there was none. Its group maps go with it.
	Delete(ctx context.Context, id uuid.UUID) (*models.Config, error)

	ListGroupMaps(ctx context.Context, ldapConfigID uuid.UUID, from pgtx.ReadFrom) ([]*models.GroupMap, error)
	CountGroupMaps(ctx context.Context, ldapConfigID uuid.UUID, from pgtx.ReadFrom) (int, error)
	// InsertGroupMap returns (nil, nil) when the config already maps that CN to that group.
	InsertGroupMap(ctx context.Context, groupMap *models.GroupMap) (*models.GroupMap, error)
	// DeleteGroupMap returns the deleted map, or (nil, nil) when the config has no such map.
	DeleteGroupMap(ctx context.Context, ldapConfigID, id uuid.UUID) (*models.GroupMap, error)
}

// AlreadyExists is the refusal for an org that has a config.
func AlreadyExists(orgID uuid.UUID) error {
	return errutil.Conflict("An LDAP configuration already exists for organization with ID '%s'.", orgID)
}
