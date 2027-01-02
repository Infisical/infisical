// Package store persists user actions (user_actions).
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/useraction/models"
)

type Store interface {
	// Find returns nil when the user has not passed the action.
	Find(ctx context.Context, userID, action string) (*models.UserAction, error)
	Insert(ctx context.Context, userID, action string) (*models.UserAction, error)
}
