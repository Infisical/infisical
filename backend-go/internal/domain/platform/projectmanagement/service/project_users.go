package service

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type ProjectUserRole struct {
	ID                       uuid.UUID
	Role                     string
	CustomRoleID             *uuid.UUID
	CustomRoleName           *string
	CustomRoleSlug           *string
	IsTemporary              bool
	TemporaryMode            *string
	TemporaryRange           *string
	TemporaryAccessStartTime *time.Time
	TemporaryAccessEndTime   *time.Time
}

// ProjectUser is a user with access to a project, directly or through a group (then ID is the
// user's group membership).
type ProjectUser struct {
	ID                   uuid.UUID
	UserID               uuid.UUID
	ProjectName          string
	Email                *string
	Username             string
	FirstName            *string
	LastName             *string
	OrgMembershipActive  bool
	OrgMembershipPending bool
	IsGroupMember        bool
	Roles                []ProjectUserRole
}

type ProjectUsers interface {
	// ListDirect lists the non-ghost users with a project membership, ordered by username; a non-empty
	// roles keeps those holding any of the built-in roles or custom role slugs.
	ListDirect(ctx context.Context, projectID string, roles []string) ([]ProjectUser, error)
	// ListThroughGroups lists the non-ghost users of the groups with a project membership.
	ListThroughGroups(ctx context.Context, projectID string) ([]ProjectUser, error)
}

// ListProjectUsers lists the project's users; with includeGroupMembers a user reached both directly
// and through a group is listed once, direct first.
func (s *Service) ListProjectUsers(ctx context.Context, actor *auth.Identity, projectID string, includeGroupMembers bool, roles []string) ([]ProjectUser, error) {
	_, ability, err := s.identityProjectAbility(ctx, actor, projectID, true)
	if err != nil {
		return nil, err
	}
	if err := ability.Assert("read", "member", nil); err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			return nil, auditlog.Denied(refusal, auditlog.Denial{Action: "read", Subject: "member"})
		}
		return nil, err
	}
	users, err := s.deps.ProjectUsers.ListDirect(ctx, projectID, roles)
	if err != nil || !includeGroupMembers {
		return users, err
	}
	viaGroups, err := s.deps.ProjectUsers.ListThroughGroups(ctx, projectID)
	if err != nil {
		return nil, err
	}
	seen := make(map[uuid.UUID]bool, len(users))
	unique := make([]ProjectUser, 0, len(users)+len(viaGroups))
	for _, u := range append(users, viaGroups...) {
		if !seen[u.UserID] {
			seen[u.UserID] = true
			unique = append(unique, u)
		}
	}
	return unique, nil
}
