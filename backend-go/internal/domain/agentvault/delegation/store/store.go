// Package store reads and writes Agent Vault delegations and the users and groups they name.
package store

import (
	"context"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/delegation/models"
)

// Page bounds a list; a zero Limit lists every row.
type Page struct {
	Limit  int
	Offset int
}

type Store interface {
	// FindViews lists the project's delegations that name someone, by identity name. Nil identityIDs lists all.
	FindViews(ctx context.Context, projectID string, identityIDs []string, page Page) ([]models.View, int, error)
	// FindForIdentity returns the identity's delegation, or nil when it has none or one naming no one.
	FindForIdentity(ctx context.Context, projectID, identityID string) (*models.Row, error)
	// IdentityMembershipID returns the identity's project membership, or "" when it isn't a member.
	IdentityMembershipID(ctx context.Context, projectID, identityID string) (string, error)
	// Catalog reads the project's bundles, services and skills, for working out what a delegation is missing.
	Catalog(ctx context.Context, projectID string) (*models.Catalog, error)
	// GroupReaches is what each group adds to its members' reach: nothing without a live role, everything with a role
	// that reaches every bundle, and otherwise its own grants.
	GroupReaches(ctx context.Context, projectID string, groupIDs []string) (map[string]avmodels.Reach, error)

	// LockMemberships takes the identity, user and group rows FOR KEY SHARE, then their project memberships FOR SHARE
	// in id order, the order a member removal locks them in.
	LockMemberships(ctx context.Context, projectID, identityID string, userIDs, groupIDs []string) ([]models.Membership, error)
	// UsersInProjectThroughGroup returns which of the users are in a group with a project membership.
	UsersInProjectThroughGroup(ctx context.Context, projectID string, userIDs []string) (map[string]bool, error)
	// LockForIdentity locks the identity's delegation row, or returns nil when it has none.
	LockForIdentity(ctx context.Context, projectID, identityID string) (*models.Row, error)
	// DeleteIfNamesNoOne deletes a selected delegation whose subjects all left.
	DeleteIfNamesNoOne(ctx context.Context, projectID, identityID string) error
	UpsertScope(ctx context.Context, projectID, identityID, membershipID string, scope models.Scope) (*models.Row, error)
	// InsertSelectedIfMissing creates a selected delegation unless the identity has one.
	InsertSelectedIfMissing(ctx context.Context, projectID, identityID, membershipID string) error
	// SubjectMembershipIDs maps each subject row of the delegation to the membership it names.
	SubjectMembershipIDs(ctx context.Context, delegationID string) (map[string]string, error)
	DeleteSubjects(ctx context.Context, subjectIDs []string) error
	// InsertSubjects skips memberships the delegation already names and returns how many it added.
	InsertSubjects(ctx context.Context, delegationID string, membershipIDs []string) (int, error)
	// RemoveSubjectsByActors returns how many subjects it removed.
	RemoveSubjectsByActors(ctx context.Context, delegationID string, userIDs, groupIDs []string) (int, error)
	// MarkChanged moves updatedAt, which subject writes alone leave alone.
	MarkChanged(ctx context.Context, delegationID string) error
	// Delete reports whether this call removed the row.
	Delete(ctx context.Context, delegationID string) (bool, error)
}
