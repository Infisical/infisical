// Package store reads secret change policies from the approvals domain tables. Writes go through the
// approvals domain, which owns those tables.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
)

// Filter narrows the policies read. PolicyID stays a string because the TS route accepts any string
// and lets Postgres reject a malformed id. EnvID also narrows each policy's environments to that one.
type Filter struct {
	PolicyID       *string
	ProjectID      *string
	EnvID          *uuid.UUID
	OrganizationID *uuid.UUID
}

// Placement is one environment a policy governs and the path pattern it governs there.
type Placement struct {
	EnvID      uuid.UUID
	SecretPath string
}

type Store interface {
	// Find returns matching policies ordered by creation, oldest first, each with its live environments
	// in project order.
	Find(ctx context.Context, f Filter) ([]*models.Policy, error)
	// FindForPath returns a secret change policy, other than excludeID, that governs one of the environments under
	// the same canonical path pattern, or nil.
	FindForPath(ctx context.Context, envIDs []uuid.UUID, secretPath string, excludeID *uuid.UUID) (*models.Policy, error)
	// CountPoliciesByEnvIDs counts the approval policies of every type placed in each environment.
	CountPoliciesByEnvIDs(ctx context.Context, envIDs []uuid.UUID) (map[uuid.UUID]int, error)
	// ReplacePlacements sets the environments and path a policy governs.
	ReplacePlacements(ctx context.Context, policyID uuid.UUID, placements []Placement) error
}
