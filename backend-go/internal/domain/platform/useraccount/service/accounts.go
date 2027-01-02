package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const notAnOrgMember = "User does not belong in the organization."

// OrgRef names an organization a user belongs to.
type OrgRef struct {
	ID   string
	Name string
	Slug string
}

// OrgMembership is a user's accepted org-scope membership, held directly or through a group.
type OrgMembership struct {
	ID               string
	ViaGroup         bool
	ProjectFavorites []string
}

// Group is a group the user is a member of in an organization.
type Group struct {
	ID    string
	Name  string
	Slug  string
	OrgID string
}

// Memberships reads and pins what the user holds in organizations.
type Memberships interface {
	// ListUserOrgs is every organization the user has an org-scope row in, whatever its status.
	ListUserOrgs(ctx context.Context, userID string, from pgtx.ReadFrom) ([]OrgRef, error)
	// FindOrgMembershipsReaching is the accepted (or status-less) org rows the user holds itself or through a group.
	FindOrgMembershipsReaching(ctx context.Context, orgID, userID string) ([]OrgMembership, error)
	// FilterDirectProjectMemberships keeps, in order and without repeats, the projects the user directly belongs to.
	FilterDirectProjectMemberships(ctx context.Context, orgID, userID string, projectIDs []string) ([]string, error)
	SaveProjectFavorites(ctx context.Context, membershipID string, projectIDs []string) error
	FindUserGroupsInOrg(ctx context.Context, orgID, userID string) ([]Group, error)
}

// MemberReadAccess asserts the actor may read the members of its organization.
type MemberReadAccess interface {
	AssertMemberRead(ctx context.Context, actor *auth.Identity) error
}

// DuplicateAccount is an account sharing the caller's email, with the organizations it belongs to.
type DuplicateAccount struct {
	User          *models.User
	Organizations []OrgRef
	IsMyAccount   bool
}

// ListAccountsWithEmail is every account registered with the email, the caller's included.
func (s *Service) ListAccountsWithEmail(ctx context.Context, userID, email string) ([]DuplicateAccount, error) {
	users, err := s.deps.Store.ListByEmail(ctx, email, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	accounts := make([]DuplicateAccount, 0, len(users))
	for _, user := range users {
		orgs, err := s.deps.Memberships.ListUserOrgs(ctx, user.ID(), pgtx.Primary)
		if err != nil {
			return nil, err
		}
		accounts = append(accounts, DuplicateAccount{User: user, Organizations: uniqueBySlug(orgs), IsMyAccount: user.ID() == userID})
	}
	return accounts, nil
}

func uniqueBySlug(orgs []OrgRef) []OrgRef {
	seen := make(map[string]bool, len(orgs))
	unique := make([]OrgRef, 0, len(orgs))
	for _, org := range orgs {
		if seen[org.Slug] {
			continue
		}
		seen[org.Slug] = true
		unique = append(unique, org)
	}
	return unique
}

// GetProjectFavorites is the projects pinned on the user's own membership of the org.
func (s *Service) GetProjectFavorites(ctx context.Context, orgID, userID string) ([]string, error) {
	memberships, err := s.deps.Memberships.FindOrgMembershipsReaching(ctx, orgID, userID)
	if err != nil {
		return nil, err
	}
	if len(memberships) == 0 {
		return nil, errutil.Forbidden(notAnOrgMember).WithName("PermissionDenied")
	}
	for _, membership := range memberships {
		if !membership.ViaGroup {
			if membership.ProjectFavorites == nil {
				return []string{}, nil
			}
			return membership.ProjectFavorites, nil
		}
	}
	return []string{}, nil
}

// SetProjectFavorites pins those of the projects the user directly belongs to, on its own org membership.
func (s *Service) SetProjectFavorites(ctx context.Context, orgID, userID string, projectIDs []string) ([]string, error) {
	memberships, err := s.deps.Memberships.FindOrgMembershipsReaching(ctx, orgID, userID)
	if err != nil {
		return nil, err
	}
	if len(memberships) == 0 {
		return nil, errutil.Forbidden(notAnOrgMember).WithName("PermissionDenied")
	}
	var own *OrgMembership
	for i := range memberships {
		if !memberships[i].ViaGroup {
			own = &memberships[i]
			break
		}
	}
	if own == nil {
		return nil, errutil.Forbidden("Project favorites can only be updated when you have direct membership in the organization.").WithName("PermissionDenied")
	}
	favorites, err := s.deps.Memberships.FilterDirectProjectMemberships(ctx, orgID, userID, projectIDs)
	if err != nil {
		return nil, err
	}
	if favorites == nil {
		favorites = []string{}
	}
	if err := s.deps.Memberships.SaveProjectFavorites(ctx, own.ID, favorites); err != nil {
		return nil, err
	}
	return favorites, nil
}

// ListUserGroups is the groups the named user belongs to in the actor's org; others' groups need Member read.
func (s *Service) ListUserGroups(ctx context.Context, actor *auth.Identity, username string) ([]Group, error) {
	user, err := s.deps.Store.FindByUsername(ctx, username)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, errutil.NotFound("The requested entity is not found").WithName("User with username '" + username + "' not found")
	}
	if user.ID() != actor.ActorID.String() {
		if err := s.deps.MemberRead.AssertMemberRead(ctx, actor); err != nil {
			return nil, err
		}
	}
	return s.deps.Memberships.FindUserGroupsInOrg(ctx, actor.OrgID.String(), user.ID())
}
