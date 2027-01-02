// Package store reads and writes PAM memberships: project-scope rows for the PAM product and resource-scope rows
// for folders and accounts, with their membership_roles.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/membership/models"
)

// NewMembership is a membership to create. Resource is nil for a PAM product (project) membership.
type NewMembership struct {
	OrgID     uuid.UUID
	ProjectID string
	Resource  *models.Resource
	Subject   models.Subject
}

type Store interface {
	ListProjectMembers(ctx context.Context, projectID string) ([]models.Member, error)
	ListResourceMembers(ctx context.Context, projectID string, r models.Resource) ([]models.Member, error)
	FindProjectMembership(ctx context.Context, projectID string, s models.Subject) (*models.Membership, error)
	FindResourceMembership(ctx context.Context, projectID string, r models.Resource, s models.Subject) (*models.Membership, error)

	Create(ctx context.Context, in NewMembership) (*models.Membership, error)
	AddRole(ctx context.Context, membershipID uuid.UUID, role string, temporary *models.TemporaryGrant) (models.Grant, error)
	// SetRole changes every role of the membership to role, adding one when it has none.
	SetRole(ctx context.Context, membershipID uuid.UUID, role string) error
	Lock(ctx context.Context, membershipID uuid.UUID) error
	// Delete removes the membership and its roles.
	Delete(ctx context.Context, membershipID uuid.UUID) error
	DeleteResourceMembershipsOf(ctx context.Context, projectID string, s models.Subject) error
	// DeleteLapsedResourceMembers removes the resource's memberships without a live role and returns whose they were.
	DeleteLapsedResourceMembers(ctx context.Context, r models.Resource, now time.Time) ([]models.Subject, error)
	CountLiveResourceMembers(ctx context.Context, r models.Resource, now time.Time) (int, error)
	// LiveProjectAdmins counts active memberships holding a live admin role, apart from and among excluded.
	LiveProjectAdmins(ctx context.Context, projectID string, excluded uuid.UUID, now time.Time) (others, amongExcluded int, err error)
	DeleteAccessRequests(ctx context.Context, projectID string, userID uuid.UUID) error

	// ActiveOrgAccess returns the users and identities that can be granted access in the org now: an active
	// direct org membership, or no direct one and an active org membership of one of their groups.
	ActiveOrgAccess(ctx context.Context, orgID uuid.UUID, userIDs, identityIDs []uuid.UUID) (map[uuid.UUID]bool, error)
	GroupInOrg(ctx context.Context, orgID, groupID uuid.UUID) (bool, error)
	GroupMembers(ctx context.Context, groupID uuid.UUID) (userIDs, identityIDs []uuid.UUID, err error)
}
