// Package store persists PAM accounts in pam_accounts.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
)

// Store is PAM account persistence. Lookups return (nil, nil) for a missing account.
type Store interface {
	Create(ctx context.Context, a *models.Account) (*models.Account, error)
	// FindDetail is the account joined with its template and folder.
	FindDetail(ctx context.Context, id uuid.UUID) (*models.Detail, error)
}
