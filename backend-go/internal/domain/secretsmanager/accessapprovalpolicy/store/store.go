// Package store reads secret access policies from the approvals domain tables. Writes of the policy itself go
// through the approvals domain, which owns those tables.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
)

// Filter narrows the policies read. PolicyID stays a string because the TS route accepts any string and lets
// Postgres reject a malformed id. EnvID also narrows each policy's environments to that one.
type Filter struct {
	PolicyID       *string
	ProjectID      *string
	EnvID          *uuid.UUID
	OrganizationID *uuid.UUID
}

// Conflict is a secret access policy already placed at a path in one of the environments asked about.
type Conflict struct {
	PolicyID uuid.UUID
	EnvID    uuid.UUID
}

type Store interface {
	// Find returns matching policies ordered by creation, oldest first.
	Find(ctx context.Context, f Filter) ([]*models.Policy, error)
	// FindConflict returns a secret access policy, other than excludeID, placed at exactly secretPath in one of envIDs.
	FindConflict(ctx context.Context, envIDs []uuid.UUID, secretPath string, excludeID *uuid.UUID) (*Conflict, error)
	// LockEnvironments locks the policy's placements so concurrent scope changes serialize.
	LockEnvironments(ctx context.Context, policyID uuid.UUID) error
	// ReplaceEnvironments sets the environments a policy governs, all at secretPath.
	ReplaceEnvironments(ctx context.Context, policyID uuid.UUID, envIDs []uuid.UUID, secretPath string) error
}
