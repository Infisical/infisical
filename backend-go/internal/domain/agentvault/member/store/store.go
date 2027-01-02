// Package store reads and changes an Agent Vault project's members and reads the organization's actors who could join it.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/member/models"
)

type ListFilter struct {
	ProjectID string
	OrgID     string
	// Types is never empty: the service answers an empty set itself.
	Types  []models.Type
	Search string
	Limit  int
	Offset int
	// ExcludeGrantOn leaves out actors who hold a grant on that resource themselves.
	ExcludeGrantOn *GrantOn
	// ExcludeDelegationID leaves out members that delegation already names.
	ExcludeDelegationID string
}

// GrantOn names one Agent Vault resource grants are held on.
type GrantOn struct {
	ResourceType string
	ResourceID   string
}

type Store interface {
	ListMembers(ctx context.Context, f ListFilter) ([]models.Member, int, error)
	// ListAvailable lists the organization's active actors who are not members yet. Ghost users and identities
	// scoped to any project are left out.
	ListAvailable(ctx context.Context, f ListFilter) ([]models.Actor, int, error)

	// UserIDsByUsername maps each username found to its user.
	UserIDsByUsername(ctx context.Context, usernames []string) (map[string]string, error)
	// UsersByAlias maps each identifier to the distinct non-ghost users whose SSO alias in the org (or its root
	// org) carries it.
	UsersByAlias(ctx context.Context, orgID string, identifiers []string) (map[string][]string, error)
	OrgStanding(ctx context.Context, orgID string, actors []models.Ref) (*models.OrgStanding, error)
	// ActorNames is not org-scoped: name only actors already proven to be in the org.
	ActorNames(ctx context.Context, actors []models.Ref) (map[string]models.Name, error)
	// IdentityProjects maps each identity scoped to a project to that project.
	IdentityProjects(ctx context.Context, identityIDs []string) (map[string]string, error)
	// FindMemberships maps each actor's key to its project membership, with roles, read from the primary.
	FindMemberships(ctx context.Context, projectID string, actors []models.Ref) (map[string]models.Membership, error)

	// LockAdmins serializes admin changes in the project (the last-admin guard).
	LockAdmins(ctx context.Context, projectID string) error
	// LockOrgAccess serializes these actors against the org access reconcile, then returns those still active.
	LockOrgAccess(ctx context.Context, orgID string, userIDs, identityIDs []string) (activeUsers, activeIdentities map[string]bool, err error)
	// CountLiveAdmins counts live admin memberships among ids, or outside them when outside is set.
	CountLiveAdmins(ctx context.Context, projectID string, ids []string, outside bool) (int, error)
	// CreateMemberships adds active project memberships holding role and returns when each actor's was created.
	CreateMemberships(ctx context.Context, orgID, projectID string, actors []models.Ref, role string) (map[string]time.Time, error)
	DeleteAccessRequests(ctx context.Context, projectID string, userIDs []string) error
	ReplaceRoles(ctx context.Context, membershipIDs []string, role string) error
	// LockMemberships locks the rows in id order, the order a delegation save takes them in.
	LockMemberships(ctx context.Context, ids []string) error
	// DeleteGrants deletes the actors' grants on the project's bundles, services and skills.
	DeleteGrants(ctx context.Context, projectID string, actors []models.Ref) error
	DeleteMemberships(ctx context.Context, ids []string) error
	// ClearPersonalValues deletes the personal values these actors (and the members of these groups) saved on
	// services they no longer reach through a grant or an admin role. Nil serviceIDs checks every service.
	ClearPersonalValues(ctx context.Context, projectID string, actors []models.Ref, serviceIDs []string) error
}
