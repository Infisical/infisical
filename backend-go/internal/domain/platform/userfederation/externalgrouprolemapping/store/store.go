// Package store reads and writes external_group_org_role_mappings.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Store interface {
	// FindByOrgID returns the org's set, empty when it has no mappings.
	FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Mappings, error)
	// LockOrgMappings serializes saves of one org's set until the transaction ends.
	LockOrgMappings(ctx context.Context, orgID uuid.UUID) error
	// Replace makes next the org's set: it deletes current's groups missing from next, updates the
	// role of those in both (keeping their row) and inserts the new ones. It returns the updated
	// and inserted rows.
	Replace(ctx context.Context, current, next *models.Mappings) (*models.Mappings, error)
	RenameGroup(ctx context.Context, orgID uuid.UUID, from, to string) error
}
