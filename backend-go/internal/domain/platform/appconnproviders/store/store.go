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
}
