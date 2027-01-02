package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/models"
)

// ListFilter narrows a project's installations. Search matches the name and the searchable location details
// case-insensitively, as literal text.
type ListFilter struct {
	ProjectID     string
	DiscoveryID   *uuid.UUID
	CertificateID *uuid.UUID
	Search        string
}

// Update changes only what it names. SetCredentials with nil Credentials clears the saved password.
type Update struct {
	Name           *string
	SetCredentials bool
	Credentials    []byte
}

type Store interface {
	// List pages the filtered installations, most recently seen first.
	List(ctx context.Context, filter ListFilter, offset, limit int) ([]*models.Listed, error)
	Count(ctx context.Context, filter ListFilter) (int, error)
	// FindByID returns nil when the installation does not exist.
	FindByID(ctx context.Context, id uuid.UUID) (*models.Installation, error)
	// FindDetail returns nil when the installation does not exist.
	FindDetail(ctx context.Context, id uuid.UUID) (*models.Detail, error)
	Update(ctx context.Context, id uuid.UUID, update Update) (*models.Installation, error)
	Delete(ctx context.Context, id uuid.UUID) error
}
