// Package store defines persistence for secret rotations and its Postgres implementation.
package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
)

// Store is the persistence contract. Every implementation (Postgres, the in-memory fake) must
// pass secretrotationtest.RunStoreContract.
//
// Rotations are returned with their folder, environment and connection resolved; rotations whose
// environment or project is pending deletion are invisible. Lookups return (nil, nil) when
// nothing matches; the service decides whether that is a NotFound.
// ErrNameTaken is returned by Create and Save when another rotation in the folder has the name.
var ErrNameTaken = errors.New("secret rotation name taken")

type Store interface {
	Create(ctx context.Context, rotation *models.Rotation) (*models.Rotation, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Rotation, error)
	FindByName(ctx context.Context, folderID uuid.UUID, name string) (*models.Rotation, error)
	// ListByProject returns the project's rotations, optionally of one type, oldest first.
	ListByProject(ctx context.Context, projectID string, rotationType *models.Type) ([]*models.Rotation, error)
	// CountByProject reads the primary: it backs a limit check that must see writes just made.
	CountByProject(ctx context.Context, projectID string) (int, error)
	// ListDue returns auto-rotating rotations whose next rotation is at or before rotateBy.
	ListDue(ctx context.Context, rotateBy time.Time) ([]*models.Rotation, error)
	// Save writes every mutable column and returns the rotation as stored.
	Save(ctx context.Context, rotation *models.Rotation) (*models.Rotation, error)
	Delete(ctx context.Context, id uuid.UUID) error
	AddSecretMappings(ctx context.Context, rotationID uuid.UUID, secretIDs []uuid.UUID) error
	// MappedSecretIDs lists the secrets the rotation writes.
	// LockFolder takes the transaction-scoped lock that serializes rotation creation in a folder.
	LockFolder(ctx context.Context, folderID uuid.UUID) error
	// ExistingIDs returns the lower-case IDs among ids that still have a rotation.
	ExistingIDs(ctx context.Context, ids []uuid.UUID) (map[string]bool, error)
	MappedSecretIDs(ctx context.Context, rotationID uuid.UUID) ([]uuid.UUID, error)
}
