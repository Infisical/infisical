// Package store persists when a service token was last used.
package store

import (
	"context"
	"time"
)

// Store writes service_tokens."lastUsed". The row belongs to the
// service-token domain; this capability only stamps that one column.
type Store interface {
	// MarkServiceTokenUsed sets lastUsed. A token deleted since it was used is not an error.
	MarkServiceTokenUsed(ctx context.Context, serviceTokenID string, lastUsed time.Time) error
	// FindServiceTokenLastUsed returns nil when the token is absent or was never used.
	FindServiceTokenLastUsed(ctx context.Context, serviceTokenID string) (*time.Time, error)
}
