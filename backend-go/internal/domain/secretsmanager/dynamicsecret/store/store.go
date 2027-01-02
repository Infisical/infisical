// Package store persists dynamic secrets (dynamic_secrets plus their resource_metadata rows) and
// their leases (dynamic_secret_leases).
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
)

// ErrNameTaken is returned when a folder already has a dynamic secret with the name.
var ErrNameTaken = errors.New("dynamic secret name taken in folder")

// Store reads and writes dynamic secrets and leases. Lookups return (nil, nil) when absent.
type Store interface {
	Create(ctx context.Context, orgID uuid.UUID, ds *models.DynamicSecret) (*models.DynamicSecret, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.DynamicSecret, error)
	FindByName(ctx context.Context, folderID uuid.UUID, name string) (*models.DynamicSecret, error)
	ListByFolder(ctx context.Context, folderID uuid.UUID) ([]*models.DynamicSecret, error)
	// Save writes the settings and status of ds.
	Save(ctx context.Context, ds *models.DynamicSecret) (*models.DynamicSecret, error)
	ReplaceMetadata(ctx context.Context, orgID, id uuid.UUID, entries []models.MetadataEntry) error
	Delete(ctx context.Context, id uuid.UUID) (*models.DynamicSecret, error)
	// SetRevocationFailing flips the flag only when it holds the opposite value and reports whether it did.
	SetRevocationFailing(ctx context.Context, id uuid.UUID, failing bool) (bool, error)

	CreateLease(ctx context.Context, lease *models.Lease) (*models.Lease, error)
	FindLease(ctx context.Context, id uuid.UUID) (*models.Lease, error)
	ListLeases(ctx context.Context, dynamicSecretID uuid.UUID) ([]*models.Lease, error)
	CountLeases(ctx context.Context, dynamicSecretID uuid.UUID) (int, error)
	SaveLease(ctx context.Context, lease *models.Lease) (*models.Lease, error)
	DeleteLease(ctx context.Context, id uuid.UUID) (*models.Lease, error)
}
