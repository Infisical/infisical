package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identitylisting/models"
)

// Store reads identity memberships with their roles, and the logins stamped on identities' org rows.
type Store interface {
	ListScopeMemberships(ctx context.Context, query models.ScopeQuery) ([]models.Membership, error)
	ListOrgLogins(ctx context.Context, orgIDs, identityIDs []uuid.UUID) ([]models.Login, error)
}
