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

type Store interface {
	// Find returns matching policies ordered by creation, oldest first, each with its live environments
	// in project order.
	Find(ctx context.Context, f Filter) ([]*models.Policy, error)
}
