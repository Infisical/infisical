// Package store persists secret folders, their versions and the commits that record them.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
)

// Store persists folders. Lookups return (nil, nil) when nothing matches.
type Store interface {
	// ListByEnv returns every folder of the environment, reserved ones included, for building a Tree.
	ListByEnv(ctx context.Context, envID uuid.UUID) ([]*models.Folder, error)
	// FindByID returns the folder unless its environment is pending deletion.
	FindByID(ctx context.Context, id uuid.UUID) (*models.Folder, error)
	// FindChildByName looks for a child of parentID named name; reserved folders match only when includeReserved.
	FindChildByName(ctx context.Context, envID, parentID uuid.UUID, name string, includeReserved bool) (*models.Folder, error)
	// FindChildByID looks for a non-reserved child of parentID with id.
	FindChildByID(ctx context.Context, envID, parentID, id uuid.UUID) (*models.Folder, error)
	// ListChildren returns the non-reserved children of parentID ordered by name.
	ListChildren(ctx context.Context, envID, parentID uuid.UUID, descending bool) ([]*models.Folder, error)
	// HasChildren reports whether any folder, reserved or not, has folderID as parent.
	HasChildren(ctx context.Context, folderID uuid.UUID) (bool, error)
	// CountByEnv counts the folders users created: not the root, not reserved.
	CountByEnv(ctx context.Context, envID uuid.UUID) (int, error)

	Create(ctx context.Context, folder *models.Folder) (*models.Folder, error)
	// Save writes the name and description and increments the version.
	Save(ctx context.Context, folder *models.Folder) (*models.Folder, error)
	Delete(ctx context.Context, id uuid.UUID) (*models.Folder, error)

	// CreateVersion snapshots the folder into secret_folder_versions.
	CreateVersion(ctx context.Context, folder *models.Folder) (uuid.UUID, error)
	// LatestVersionID returns the newest version of the folder, nil when it has none.
	LatestVersionID(ctx context.Context, folderID uuid.UUID) (*uuid.UUID, error)
	CreateCommit(ctx context.Context, commit models.Commit) (uuid.UUID, error)

	// LockForUpdate row-locks the folders so concurrent secret inserts into them wait for this transaction.
	LockForUpdate(ctx context.Context, ids []uuid.UUID) error
	// LockEnvironmentCreation serialises folder creation within one environment until the transaction ends.
	LockEnvironmentCreation(ctx context.Context, envID uuid.UUID) error
}
