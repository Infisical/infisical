// Package store persists one-time tokens (auth_tokens) and the signup codes that live in the key store.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Store interface {
	// Find returns nil when the user has no such token.
	Find(ctx context.Context, key models.Key, readFrom pgtx.ReadFrom) (*models.OneTimeToken, error)
	InsertMany(ctx context.Context, tokens []models.NewToken) error
	// Delete returns the tokens it removed.
	Delete(ctx context.Context, key models.Key) ([]*models.OneTimeToken, error)
	// DeleteMany removes the tokens of many users in one statement. Every key names an organization.
	DeleteMany(ctx context.Context, keys []models.Key) error
	DecrementTries(ctx context.Context, key models.Key) error
}

// SignupOTP is the code sent to an email that has no account yet.
type SignupOTP struct {
	TokenHash string
	TriesLeft int
	ExpiresAt time.Time
}

// SignupOTPCache keeps signup codes keyed by the hash of the email they were sent to.
type SignupOTPCache interface {
	Put(ctx context.Context, emailHash string, otp SignupOTP, ttl time.Duration) error
	// Find returns nil when the email has no code.
	Find(ctx context.Context, emailHash string) (*SignupOTP, error)
	Delete(ctx context.Context, emailHash string) error
	// WithLock runs work while holding the email's lock, so concurrent guesses see each other's tries.
	WithLock(ctx context.Context, emailHash string, work func(ctx context.Context) error) error
}
