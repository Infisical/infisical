// Package store reads and writes incident_contacts.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/incidentcontacts/models"
)

// Store lookups return (nil, nil) when the contact does not exist.
type Store interface {
	ListByOrg(ctx context.Context, orgID uuid.UUID) ([]*models.Contact, error)
	FindByEmail(ctx context.Context, orgID uuid.UUID, email string) (*models.Contact, error)
	// CountInOrgTree counts the contacts of a root organization and its sub-organizations.
	CountInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int, error)
	Insert(ctx context.Context, contact *models.Contact) (*models.Contact, error)
	// Delete removes the contact only when it belongs to orgID and returns what it removed.
	Delete(ctx context.Context, orgID, id uuid.UUID) (*models.Contact, error)
}
