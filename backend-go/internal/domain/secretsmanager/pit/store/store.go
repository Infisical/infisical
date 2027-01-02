package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
)

// Store reads a folder's commit history. Commits whose only changes are personal secret overrides are not part of
// the history and are left out of every method.
type Store interface {
	CountByFolder(ctx context.Context, folderID uuid.UUID) (int, error)
	ListByFolder(ctx context.Context, folderID uuid.UUID, opts models.ListOptions) (*models.Page, error)
	ListAuthors(ctx context.Context, folderID uuid.UUID) ([]models.Author, error)
}
