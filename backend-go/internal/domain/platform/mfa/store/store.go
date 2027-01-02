// Package store persists a user's second factors.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
)

// Store returns (nil, nil) for a row that does not exist.
type Store interface {
	FindTotp(ctx context.Context, userID string) (*models.TotpFactor, error)
	HasVerifiedTotp(ctx context.Context, userID string) (bool, error)
	InsertTotp(ctx context.Context, userID string, encryptedSecret []byte) (*models.TotpFactor, error)
	SaveTotpVerified(ctx context.Context, factor *models.TotpFactor) error
	DeleteTotp(ctx context.Context, userID string) error

	CountWebAuthnCredentials(ctx context.Context, userID string) (int, error)

	FindRecoveryCodes(ctx context.Context, userID string) (*models.RecoveryCodeSet, error)
	// FindRecoveryCodesForUpdate locks the set for the transaction, so concurrent uses of one code take turns.
	FindRecoveryCodesForUpdate(ctx context.Context, userID string) (*models.RecoveryCodeSet, error)
	// ReplaceRecoveryCodes stores the set in place of any the user had.
	ReplaceRecoveryCodes(ctx context.Context, set *models.RecoveryCodeSet) error
	SaveRecoveryCodes(ctx context.Context, set *models.RecoveryCodeSet) error
	DeleteRecoveryCodes(ctx context.Context, userID string) error
}
