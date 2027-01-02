// Package store reads and writes the organizations table.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Store lookups return (nil, nil) when the organization does not exist.
type Store interface {
	// Find reads a root organization or a sub-organization.
	Find(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Organization, error)
	// FindRootOrgID is the organization's own id for a root organization.
	FindRootOrgID(ctx context.Context, id uuid.UUID) (*uuid.UUID, error)
	FindView(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.View, error)
	// ListViewsByIDs leaves out the ids that name no organization.
	ListViewsByIDs(ctx context.Context, ids []uuid.UUID) ([]models.View, error)
	// SavePrivilegeSystemUpgrade writes the upgrade only while the stored organization is still on the
	// old privilege system, and reports whether it did.
	SavePrivilegeSystemUpgrade(ctx context.Context, org *models.Organization) (bool, error)
}
