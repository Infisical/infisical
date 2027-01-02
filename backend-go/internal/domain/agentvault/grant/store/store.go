// Package store reads and writes the direct grants on an Agent Vault project's services and skills.
package store

import (
	"context"
	"errors"

	"github.com/infisical/api/internal/domain/agentvault/grant/models"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
)

// ErrAlreadyGranted is a grant that lost a race with a concurrent one on the memberships unique index.
var ErrAlreadyGranted = errors.New("grant: already granted")

type ListFilter struct {
	ProjectID  string
	OrgID      string
	Kind       models.Kind
	ResourceID string
	Type       *member.Type
	Search     string
	Limit      int
	Offset     int
}

type Store interface {
	// FindTarget reads a project's service or skill; inline ones, which belong to a session, are left out.
	FindTarget(ctx context.Context, kind models.Kind, projectID, id string) (*models.Target, error)
	// LockTarget locks the resource's row for the grant change and reports whether it still exists.
	LockTarget(ctx context.Context, kind models.Kind, projectID, id string) (bool, error)
	// ListGrantees pages the actors with an active grant on the resource, oldest grant first.
	ListGrantees(ctx context.Context, f ListFilter) ([]models.Grantee, int, error)
	AccessFacts(ctx context.Context, kind models.Kind, projectID, resourceID string, actors []member.Ref) (*models.AccessFacts, error)
	// ProjectMembers returns the keys of the actors holding a project membership, active or not.
	ProjectMembers(ctx context.Context, projectID string, actors []member.Ref) (map[string]bool, error)
	// InProjectThroughGroup reports whether a user or identity is in a group with a project membership.
	InProjectThroughGroup(ctx context.Context, projectID string, actor member.Ref) (bool, error)
	// LockProjectMemberships share-locks the actors and their project memberships against a concurrent removal, and
	// returns the keys of those still members.
	LockProjectMemberships(ctx context.Context, projectID string, actors []member.Ref) (map[string]bool, error)
	// FindGrants reads the resource's grants, active or not, held by these actors, or by anyone when actors is nil.
	FindGrants(ctx context.Context, kind models.Kind, projectID, resourceID string, actors []member.Ref) ([]models.Grant, error)
	// CreateGrants returns ErrAlreadyGranted when an actor already holds one.
	CreateGrants(ctx context.Context, orgID, projectID string, kind models.Kind, resourceID string, actors []member.Ref) ([]models.Grant, error)
	DeleteGrants(ctx context.Context, membershipIDs []string) error
}
