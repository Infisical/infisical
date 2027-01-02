// Package store persists resource auth bindings, with their method's config, and enrollment tokens.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// KubernetesReviewer selects the bindings whose Kubernetes review is proxied
// through a gateway or a gateway pool; set exactly one field.
type KubernetesReviewer struct {
	GatewayID     string
	GatewayPoolID string
}

// Bindings persists resource_auth_methods together with
// resource_{aws,gcp,kubernetes}_auths: one binding per resource, holding its
// method's config row.
type Bindings interface {
	FindByResource(ctx context.Context, resource models.ResourceRef, from pgtx.ReadFrom) (*models.Binding, error)
	FindByID(ctx context.Context, id string, from pgtx.ReadFrom) (*models.Binding, error)
	Insert(ctx context.Context, binding *models.Binding) error
	// Save persists the method and its config: the other methods' config rows
	// are deleted, the current one upserted.
	Save(ctx context.Context, binding *models.Binding) error
	ListKubernetesReviewers(ctx context.Context, through KubernetesReviewer) ([]*models.Binding, error)
	// LockResource serializes writers of one resource's binding until the
	// transaction ends. Call it inside a transaction only.
	LockResource(ctx context.Context, resource models.ResourceRef) error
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

// IdentityNames reads the name of the machine identity a legacy gateway or
// relay is bound to. Machine Identities owns the table; this read is the
// declared exception of the TS domain, which is built before it.
type IdentityNames interface {
	// FindName returns nil when the identity does not exist.
	FindName(ctx context.Context, identityID string) (*string, error)
}
