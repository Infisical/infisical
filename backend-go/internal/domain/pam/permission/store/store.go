// Package store reads the PAM memberships permission checks evaluate. PAM memberships are rows of the shared
// memberships and membership_roles tables scoped to the PAM project (product) or a folder or account (resource).
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/permission/models"
)

type Store interface {
	// FindProjectAccess returns the actor's active project memberships' roles, directly or through groups,
	// or nil when it holds no active membership on the project.
	FindProjectAccess(ctx context.Context, orgID uuid.UUID, projectID string, actor models.Actor) (*models.ProjectAccess, error)
	// IsOrgMember is true when the actor holds an active org membership, directly or through a group.
	IsOrgMember(ctx context.Context, orgID uuid.UUID, actor models.Actor) (bool, error)
	// ListResourceMemberships lists the PAM resource memberships each actor holds in the project, directly or
	// through groups. An empty resources list means every folder and account.
	ListResourceMemberships(ctx context.Context, projectID string, actors []models.Actor, resources []models.Resource) ([]models.ActorMembership, error)
}
