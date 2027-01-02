package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
)

// NewMember is a signer membership to create.
type NewMember struct {
	OrgID     uuid.UUID
	ProjectID string
	SignerID  uuid.UUID
	Member    models.MemberRef
	Role      models.Role
}

// MemberStore reads and writes signer memberships (memberships rows scoped to the signer resource) and reads the
// users, identities and groups they name.
type MemberStore interface {
	// ListMembers returns the signer's memberships, oldest first, with their details.
	ListMembers(ctx context.Context, projectID string, signerID uuid.UUID) ([]models.Member, error)
	// FindMember returns the principal's membership on the signer, or nil.
	FindMember(ctx context.Context, projectID string, signerID uuid.UUID, ref models.MemberRef) (*models.Member, error)
	// HasProjectMembership reports whether the principal has a direct membership on the project.
	HasProjectMembership(ctx context.Context, projectID string, ref models.MemberRef) (bool, error)
	// ProjectUserMembers returns which of the users have a direct membership on the project.
	ProjectUserMembers(ctx context.Context, projectID string, userIDs []uuid.UUID) (map[uuid.UUID]bool, error)
	// UserIDsByUsername maps each username that exists to its user.
	UserIDsByUsername(ctx context.Context, usernames []string) (map[string]uuid.UUID, error)
	// OrgPresence reads the principal's organization membership and its active access through groups.
	OrgPresence(ctx context.Context, orgID uuid.UUID, ref models.MemberRef) (models.OrgPresence, error)
	// LockOrgAccess takes the advisory locks org access reconciliation takes for the actor, for the rest of the
	// transaction. Only valid inside a transaction.
	LockOrgAccess(ctx context.Context, orgID uuid.UUID, actorID uuid.UUID) error
	// GroupMembers returns the users (or identities) of the groups.
	GroupMembers(ctx context.Context, kind models.MemberKind, groupIDs []uuid.UUID) ([]models.GroupMember, error)
	// ActorDetails returns the details of the users (or identities) that exist.
	ActorDetails(ctx context.Context, kind models.MemberKind, ids []uuid.UUID) (map[uuid.UUID]*models.MemberDetails, error)
	CreateMember(ctx context.Context, in *NewMember) (*models.Member, error)
	// UpdateMemberRole replaces the membership's role with a built-in one.
	UpdateMemberRole(ctx context.Context, membershipID uuid.UUID, role models.Role) error
	// DeleteMember deletes the membership and its roles.
	DeleteMember(ctx context.Context, membershipID uuid.UUID) error
}
