package orgpermission

import (
	"context"
	"time"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// ActorGrants reads the roles and privileges an actor holds in a scope (Access Control).
type ActorGrants interface {
	Get(ctx context.Context, actor accesscontrol.Actor, scope accesscontrol.Scope) (accesscontrol.ActorGrants, error)
}

// RoleResolver reads custom roles by slug (Access Control).
type RoleResolver interface {
	Resolve(ctx context.Context, owner accesscontrol.RoleOwner, slugs, builtInSlugs []string, ignoreUnresolved bool) ([]accesscontrolservice.ResolvedRole, error)
}

// PrivilegeSystem tells which privilege system an organization uses.
type PrivilegeSystem interface {
	UsesNewPrivilegeSystem(ctx context.Context, orgID uuid.UUID) (bool, error)
}

type Deps struct {
	Grants          ActorGrants
	Roles           RoleResolver
	PrivilegeSystem PrivilegeSystem
	// Now defaults to time.Now.
	Now func() time.Time
}

type Service struct {
	deps Deps
}

func NewService(deps Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{deps: deps}
}

func holderOf(actor *auth.Identity) accesscontrol.Actor {
	kind := accesscontrol.ActorUser
	if actor.Actor == auth.ActorTypeIdentity {
		kind = accesscontrol.ActorIdentity
	}
	return accesscontrol.Actor{Kind: kind, ID: actor.ActorID}
}

// GetOrgPermission builds the actor's permission at orgID. It refuses, in this order, an actor that cannot hold access (a gateway, a service token), an organization
// other than the one the actor's token is scoped to, an actor with no membership there, and an
// organization at the wrong level for scope.
func (s *Service) GetOrgPermission(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, scope ActionScope) (*Permission, error) {
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return nil, errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	if orgID != actor.OrgID {
		return nil, errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	grants, err := s.deps.Grants.Get(ctx, holderOf(actor), accesscontrol.OrgScope(orgID))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization permission").WithErrf("orgpermission.GetOrgPermission(orgId=%s, actorId=%s): %w", orgID, actor.ActorID, err)
	}
	if !grants.HasMembership() {
		return nil, errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.", orgID, actor.Actor)
	}
	if err := (Level{OrgID: actor.OrgID, RootOrgID: actor.RootOrgID}).AssertScope(scope); err != nil {
		return nil, err
	}
	usesNew, err := s.deps.PrivilegeSystem.UsesNewPrivilegeSystem(ctx, orgID)
	if err != nil {
		return nil, err
	}
	scopes, delegated := actor.DelegatedOAuthScopes()
	return FromGrants(grants, scopes, delegated, usesNew, s.deps.Now())
}

// RolePermission is what one role grants. Role is nil for a built-in role.
type RolePermission struct {
	Slug       string
	Permission *casl.Ability
	Role       *accesscontrol.Role
}

// PermissionByRoles builds the permission of each role slug of an organization, built-in or custom.
// A custom slug with no role is refused, or left out when ignoreUnresolved is set.
func (s *Service) PermissionByRoles(ctx context.Context, orgID uuid.UUID, slugs []string, ignoreUnresolved bool) ([]RolePermission, error) {
	// "custom" is listed as built in so it resolves to no rules, not to a custom role with that slug.
	resolved, err := s.deps.Roles.Resolve(ctx, accesscontrol.OrgRoles(orgID), slugs, MembershipRoleSlugs, ignoreUnresolved)
	if err != nil {
		return nil, err
	}
	permissions := make([]RolePermission, len(resolved))
	for i, role := range resolved {
		ability, err := ForGrant(role.Grant, nil)
		if err != nil {
			return nil, err
		}
		permissions[i] = RolePermission{Slug: role.Slug, Permission: ability, Role: role.Role}
	}
	return permissions, nil
}

// HeldRolePermissions is what a member holds now, for a privilege boundary. Roles that no longer
// resolve are skipped.
func (s *Service) HeldRolePermissions(ctx context.Context, orgID uuid.UUID, slugs []string) ([]RolePermission, error) {
	return s.PermissionByRoles(ctx, orgID, slugs, true)
}

// BoundedRolePermissions is the permission of the roles being granted that need a bound; none when
// no role does.
func (s *Service) BoundedRolePermissions(ctx context.Context, orgID uuid.UUID, slugs []string) ([]RolePermission, error) {
	bounded := RolesNeedingBounds(slugs)
	if len(bounded) == 0 {
		return nil, nil
	}
	return s.PermissionByRoles(ctx, orgID, bounded, false)
}

// GrantPermissions lists the permission of each distinct grant another member holds at the
// organization, with the member's identity filled into templated rules. name is the user's username
// or the identity's name.
func (s *Service) GrantPermissions(ctx context.Context, member accesscontrol.Actor, name string, orgID uuid.UUID) ([]*casl.Ability, error) {
	grants, err := s.deps.Grants.Get(ctx, member, accesscontrol.OrgScope(orgID))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization permission").WithErrf("orgpermission.GrantPermissions(orgId=%s, actorId=%s): %w", orgID, member.ID, err)
	}
	identity := &casl.TemplateIdentity{ID: member.ID.String(), Username: name, Metadata: grants.AttributeMap()}
	var permissions []*casl.Ability
	for _, grant := range grants.DistinctActiveGrants([]string{RoleNoAccess}, s.deps.Now()) {
		ability, err := ForGrant(grant, identity)
		if err != nil {
			return nil, err
		}
		permissions = append(permissions, ability)
	}
	return permissions, nil
}

// CanBypassSso reports whether the user's roles at the root organization allow signing in around its
// SSO enforcement. A user with no membership there cannot.
func (s *Service) CanBypassSso(ctx context.Context, userID, rootOrgID uuid.UUID) (bool, error) {
	grants, err := s.deps.Grants.Get(ctx, accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: userID}, accesscontrol.OrgScope(rootOrgID))
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load organization permission").WithErrf("orgpermission.CanBypassSso(orgId=%s, userId=%s): %w", rootOrgID, userID, err)
	}
	if !grants.HasMembership() {
		return false, nil
	}
	return GrantsSsoBypass(grants, s.deps.Now())
}
