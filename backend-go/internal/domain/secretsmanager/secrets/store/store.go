// Package store persists secrets (secrets_v2), their versions and tag links.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
)

// Key identifies a secret in a folder; UserID is set only for personal overrides.
type Key struct {
	FolderID uuid.UUID
	Key      string
	Type     models.Type
	UserID   *uuid.UUID
}

// Store is the persistence contract. Every implementation (Postgres, the in-memory fake) must pass
// secretstest.RunStoreContract. Lookups return (nil, nil) when nothing matches.
type Store interface {
	// Create inserts the secret, its first version and its tag links.
	Create(ctx context.Context, secret *models.Secret, actor models.Actor) (*models.Secret, error)
	Find(ctx context.Context, key Key) (*models.Secret, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Secret, error)
	// Save writes an applied change and records it as a new version.
	Save(ctx context.Context, secret *models.Secret, actor models.Actor) (*models.Secret, error)
	// Delete removes the secret; deleting a shared secret also removes the personal overrides of its key.
	Delete(ctx context.Context, key Key) ([]*models.Secret, error)
	// Versions lists a secret's versions, newest first.
	Versions(ctx context.Context, secretID uuid.UUID) ([]models.Version, error)
}
