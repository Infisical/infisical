// Package store persists secret imports in secret_imports.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
)

// SourceEnv is the environment an import reads from.
type SourceEnv struct {
	ID          uuid.UUID
	Slug        string
	Name        string
	ProjectID   string
	ProjectName *string
}

// Listed is an import whose source environment and project are live.
type Listed struct {
	Import *models.Import
	Source SourceEnv
}

type ListFilter struct {
	FolderID uuid.UUID
	Search   string
	Limit    int
	Offset   int
	// ExcludeReplication leaves out replication imports; their secrets are read through the reserved import.
	ExcludeReplication bool
}

type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Import, error)
	FindInFolder(ctx context.Context, folderID, id uuid.UUID) (*models.Import, error)
	// FindReading returns an import in folderID reading sourcePath in sourceEnv, as stored.
	FindReading(ctx context.Context, folderID, sourceEnv uuid.UUID, sourcePath string) (*models.Import, error)
	// List leaves out imports whose source environment or project is being deleted.
	List(ctx context.Context, filter ListFilter) ([]Listed, error)
	// ListReadable returns the non-replication imports of the folders, in position order, whose source
	// environment and project are live.
	ListReadable(ctx context.Context, folderIDs []uuid.UUID) ([]Listed, error)
	// FindManyWithSource returns the imports with the ids whose source environment is live.
	FindManyWithSource(ctx context.Context, ids []uuid.UUID) ([]Listed, error)
	// ListAllInFolder includes imports whose source is being deleted.
	ListAllInFolder(ctx context.Context, folderID uuid.UUID) ([]*models.Import, error)
	CountInFolder(ctx context.Context, folderID uuid.UUID) (int, error)
	LastPosition(ctx context.Context, folderID uuid.UUID) (int, error)
	Create(ctx context.Context, imp *models.Import) (*models.Import, error)
	Save(ctx context.Context, imp *models.Import) (*models.Import, error)
	Delete(ctx context.Context, folderID, id uuid.UUID) (*models.Import, error)
	// Shift moves the imports between position and target by step to make room at target; a
	// target of -1 closes the gap left at position.
	Shift(ctx context.Context, folderID uuid.UUID, position, target, step int) error
	SetPositions(ctx context.Context, positions map[uuid.UUID]int) error
}
