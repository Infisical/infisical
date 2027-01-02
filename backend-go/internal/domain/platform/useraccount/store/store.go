// Package store persists user accounts (users, user_encryption_keys). Each save writes only the
// columns its change touches, because other code still writes the rest of the row.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Store lookups and saves return nil when the user does not exist.
type Store interface {
	FindByID(ctx context.Context, userID string, from pgtx.ReadFrom) (*models.User, error)
	FindProfile(ctx context.Context, userID string) (*models.Profile, error)
	SaveName(ctx context.Context, user *models.User) (*models.User, error)
	SaveAuthMethods(ctx context.Context, user *models.User) (*models.User, error)
}
