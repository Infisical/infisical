// Package store persists KMIP servers in kmip_servers.
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmipserver/models"
)

// ErrNameTaken is returned by Create when the organization already has a server with that name.
var ErrNameTaken = errors.New("kmipserver: name already used in the organization")

type Store interface {
	Create(ctx context.Context, server *models.Server) (*models.Server, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Server, error)
	FindInOrg(ctx context.Context, orgID, id uuid.UUID) (*models.Server, error)
	ListByOrg(ctx context.Context, orgID uuid.UUID) ([]*models.Server, error)
	// Update, Delete and BumpTokenVersion return nil when the server does not exist.
	Update(ctx context.Context, id uuid.UUID, changes models.Changes) (*models.Server, error)
	Delete(ctx context.Context, id uuid.UUID) (*models.Server, error)
	// BumpTokenVersion invalidates every access token issued to the server so far.
	BumpTokenVersion(ctx context.Context, id uuid.UUID) (*models.Server, error)
}
