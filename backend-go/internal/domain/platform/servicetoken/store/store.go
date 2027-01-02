// Package store persists service tokens in the service_tokens table.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/servicetoken/models"
)

type Store interface {
	FindByID(ctx context.Context, id string) (*models.Token, error)
	// Insert returns the token as stored, with the database's timestamps.
	Insert(ctx context.Context, token *models.Token) (*models.Token, error)
	// DeleteByID returns the deleted token, nil when there was none.
	DeleteByID(ctx context.Context, id string) (*models.Token, error)
	// CountByProjectOnPrimary guards the per-project limit, so it must see every committed token.
	CountByProjectOnPrimary(ctx context.Context, projectID string) (int, error)
}
