// Package store reads app connections for the provider lookups and saves credentials a provider refreshed.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
)

type Store interface {
	// FindByID returns (nil, nil) when no connection has the ID.
	FindByID(ctx context.Context, id uuid.UUID) (*models.Connection, error)
	// ReplaceCredentials stores new encrypted credentials. With ifCurrent set it only writes when the
	// stored credentials still equal ifCurrent, and reports false when they changed or the row is gone.
	ReplaceCredentials(ctx context.Context, id uuid.UUID, encrypted, ifCurrent []byte) (bool, error)
	FindByName(ctx context.Context, orgID uuid.UUID, projectID, name string) (*models.Connection, error)
	List(ctx context.Context, app models.App, orgID uuid.UUID, projectID string, available bool) ([]*models.Connection, error)
	Create(ctx context.Context, input models.Record) (*models.Connection, error)
	Update(ctx context.Context, id uuid.UUID, changes models.Changes) (*models.Connection, error)
	CountInOrgTree(ctx context.Context, orgID uuid.UUID) (int, error)
	Lock(ctx context.Context, id uuid.UUID) error
	Delete(ctx context.Context, id uuid.UUID) (*models.Connection, error)
	DeleteRefusal(ctx context.Context, app models.App, id uuid.UUID) error
}
