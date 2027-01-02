// Package store reads resource auth bindings and persists enrollment tokens.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
)

// Bindings reads resource_auth_methods: one row per resource.
type Bindings interface {
	FindByResource(ctx context.Context, resource models.ResourceRef) (*models.Binding, error)
}

// EnrollmentTokens persists resource_token_auths.
type EnrollmentTokens interface {
	FindByHash(ctx context.Context, tokenHash string) (*models.EnrollmentToken, error)
	HasPending(ctx context.Context, bindingID string) (bool, error)
	Insert(ctx context.Context, token *models.EnrollmentToken) error
	// DeleteByID reports false when the row was already gone, which is how a
	// second use of a single-use token is detected.
	DeleteByID(ctx context.Context, id string) (bool, error)
	DeleteForBinding(ctx context.Context, bindingID string) (int, error)
}
