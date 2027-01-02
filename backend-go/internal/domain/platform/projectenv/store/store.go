// Package store reads and writes project_environments.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectenv/models"
)

// NewEnvironment is the row Insert writes.
type NewEnvironment struct {
	ProjectID string
	Name      string
	Slug      string
	Position  int
}

// Patch changes only the fields that are set.
type Patch struct {
	Name     *string
	Slug     *string
	Position *int
}

// DeletedBy names who deleted an environment; at most one is set.
type DeletedBy struct {
	UserID     *uuid.UUID
	IdentityID *uuid.UUID
}

// Store lookups return (nil, nil) for a missing row. "Live" means not scheduled for deletion.
type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Environment, error)
	FindInProject(ctx context.Context, id uuid.UUID, projectID string) (*models.Environment, error)
	FindBySlug(ctx context.Context, projectID, slug string) (*models.Environment, error)
	FindAtPosition(ctx context.Context, projectID string, position int) (*models.Environment, error)
	// FindIncludingDeleted and FindSlugHolder also see environments scheduled for deletion.
	FindIncludingDeleted(ctx context.Context, id uuid.UUID) (*models.Environment, error)
	FindSlugHolder(ctx context.Context, projectID, slug string) (*models.Environment, error)
	ListExpired(ctx context.Context, now time.Time, limit int) ([]*models.Environment, error)
	CountLive(ctx context.Context, projectID string) (int, error)
	// LastPosition locks the project's environments and returns the highest position, deleted
	// ones included, or 0.
	LastPosition(ctx context.Context, projectID string) (int, error)

	Insert(ctx context.Context, env NewEnvironment) (*models.Environment, error)
	Update(ctx context.Context, id uuid.UUID, patch Patch) (*models.Environment, error)
	// ShiftPositionsFrom moves every environment at position or after one place down the list.
	ShiftPositionsFrom(ctx context.Context, projectID string, position int) error
	// MovePositions shifts the environments between from and to so from's holder can take to.
	MovePositions(ctx context.Context, projectID string, from, to int) error
	// ClosePositionGap moves every environment after position one place up.
	ClosePositionGap(ctx context.Context, projectID string, position int) error

	SoftDelete(ctx context.Context, id uuid.UUID, projectID string, deleteAfter, softDeletedAt time.Time, by DeletedBy, position int) (*models.Environment, error)
	// Restore brings back an environment still inside its grace period at now.
	Restore(ctx context.Context, id uuid.UUID, projectID string, position int, now time.Time) (*models.Environment, error)
	// Delete removes the row, live or not.
	Delete(ctx context.Context, id uuid.UUID, projectID string) (*models.Environment, error)
	DeleteIfExpired(ctx context.Context, id uuid.UUID, projectID string, now time.Time) (*models.Environment, error)
}
