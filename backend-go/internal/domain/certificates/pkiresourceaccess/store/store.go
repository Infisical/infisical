// Package store reads PKI resources and their access grants (memberships scoped to one resource).
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
)

// ErrAlreadyGranted is returned when the target already holds a direct grant on the resource.
var ErrAlreadyGranted = errors.New("already granted")

// Store reads every lookup on the primary: each one guards a grant change.
type Store interface {
	// FindResource returns the resource when it belongs to the project.
	FindResource(ctx context.Context, projectID string, t models.ResourceType, id string) (*models.Resource, error)
	ListMemberships(ctx context.Context, scope models.Scope) ([]models.Membership, error)
	FindMembership(ctx context.Context, scope models.Scope, id uuid.UUID) (*models.Membership, error)
	FindMembershipOf(ctx context.Context, scope models.Scope, kind models.MemberKind, actorID uuid.UUID) (*models.Membership, error)
	// Standing reads what the actor holds in the organization and project, and on the resource when one is given.
	Standing(ctx context.Context, orgID uuid.UUID, projectID string, kind models.MemberKind, actorID uuid.UUID, resource *models.Scope) (models.Standing, error)
	// MyResourceRoles lists the roles an actor holds, directly or through groups, on resources of one type.
	MyResourceRoles(ctx context.Context, projectID string, t models.ResourceType, kind models.MemberKind, actorID uuid.UUID) ([]models.ResourceRole, error)

	InsertMembership(ctx context.Context, scope models.Scope, kind models.MemberKind, actorID uuid.UUID, role models.Role) (*models.Membership, error)
	ReplaceRole(ctx context.Context, membershipID uuid.UUID, role models.Role) error
	DeleteMembership(ctx context.Context, membershipID uuid.UUID) error
	// LockLastAdmin serializes changes that could remove the resource's last Admin.
	LockLastAdmin(ctx context.Context, scope models.Scope) error
	// LockOrgAccess holds the actor's organization access steady until the transaction ends.
	LockOrgAccess(ctx context.Context, orgID uuid.UUID, actorID uuid.UUID) error
}
