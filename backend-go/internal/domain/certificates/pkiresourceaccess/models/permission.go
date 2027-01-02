package models

import (
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// NotProductMember refuses an actor with no live Certificate Manager role.
const NotProductMember = "You are not a member of Certificate Manager."

// OAuth scopes a delegated token can carry for Certificate Manager.
const (
	OAuthScopeRead  = "certificate-manager:read"
	OAuthScopeWrite = "certificate-manager:write"
)

func can(t ResourceType, actions ...Action) []casl.Rule {
	names := make([]string, len(actions))
	for i, a := range actions {
		names[i] = string(a)
	}
	return []casl.Rule{{Action: names, Subject: casl.StringList{string(t)}, ActionIsList: true}}
}

func roleRules(t ResourceType, role HeldRole) ([]casl.Rule, error) {
	if role.Custom {
		return nil, errutil.BadRequest("Custom resource-level roles are not supported.")
	}
	switch Role(role.Slug) {
	case RoleOperator:
		return can(t, ActionRead, ActionEdit), nil
	case RoleAdmin:
		actions := []Action{ActionRead, ActionEdit, ActionDelete, ActionManageAccess}
		if t == CertificateAuthority {
			actions = append(actions, ActionManageDeleteProtection)
		}
		return can(t, actions...), nil
	}
	return nil, errutil.NotFound("Certificate Manager resource role '%s' not found.", role.Slug).WithName("PkiResourceRoleInvalid")
}

func oauthAllowlist(t ResourceType, scopes []string) []casl.SubjectActions {
	var allowlist []casl.SubjectActions
	for _, scope := range scopes {
		switch scope {
		case OAuthScopeRead:
			allowlist = append(allowlist, casl.SubjectActions{Subject: string(t), Actions: []string{string(ActionRead)}})
		case OAuthScopeWrite:
			allowlist = append(allowlist, casl.SubjectActions{Subject: string(t), Actions: []string{string(ActionEdit), string(ActionDelete)}})
		}
	}
	return allowlist
}

// HeldRole is a role in force on the actor's memberships on the resource.
type HeldRole struct {
	Slug   string
	Custom bool
}

// PermissionInput is everything a resource permission is built from.
type PermissionInput struct {
	ResourceType ResourceType
	// HasMembership is true when the actor holds a membership on the resource, directly or through a group.
	HasMembership bool
	ActiveRoles   []HeldRole
	// IsProductMember is true when the actor holds a Certificate Manager role in force other than No Access.
	IsProductMember bool
	// IsProjectAdmin is true when the actor holds the Certificate Manager admin role.
	IsProjectAdmin bool
	OAuthScopes    []string
	Delegated      bool
}

// Permission is what the actor may do on one PKI resource.
type Permission struct {
	resourceType   ResourceType
	ability        *casl.Ability
	isProjectAdmin bool
}

// NewPermission builds the resource permission: every Certificate Manager member reads, the roles held
// on the resource add to that, and a Product Admin also reads and manages access. Anyone without a
// live Certificate Manager role is refused.
func NewPermission(in PermissionInput) (*Permission, error) {
	if !in.IsProductMember {
		return nil, errutil.Forbidden(NotProductMember).WithName("PermissionDenied")
	}
	t := in.ResourceType
	rules := can(t, ActionRead)
	isProjectAdmin := in.IsProjectAdmin
	if in.HasMembership {
		sets := make([][]casl.Rule, 0, len(in.ActiveRoles))
		for _, role := range in.ActiveRoles {
			held, err := roleRules(t, role)
			if err != nil {
				return nil, err
			}
			sets = append(sets, held)
		}
		rules = append(rules, casl.MergeRules(sets...)...)
	}
	if isProjectAdmin {
		rules = append(rules, can(t, ActionRead, ActionManageAccess)...)
	}
	if in.Delegated {
		rules = casl.NarrowRules(rules, oauthAllowlist(t, in.OAuthScopes))
	}
	ability, err := casl.NewAbility(rules)
	if err != nil {
		return nil, err
	}
	return &Permission{resourceType: t, ability: ability, isProjectAdmin: isProjectAdmin}, nil
}

func (p *Permission) Can(action Action) bool {
	return p.ability.Can(string(action), string(p.resourceType), nil)
}

func (p *Permission) IsProjectAdmin() bool { return p.isProjectAdmin }

// Capabilities is what the caller may do on the resource, for the Manage Access screen.
type Capabilities struct {
	CanRead, CanEdit, CanDelete, CanManageAccess, IsProjectAdmin bool
}

func (p *Permission) Capabilities() Capabilities {
	return Capabilities{
		CanRead: p.Can(ActionRead), CanEdit: p.Can(ActionEdit), CanDelete: p.Can(ActionDelete),
		CanManageAccess: p.Can(ActionManageAccess), IsProjectAdmin: p.isProjectAdmin,
	}
}

// Refusal is the denial of action on the named resource, or nil when it is allowed.
func (p *Permission) Refusal(action Action, resourceName string) *errutil.Error {
	if p.Can(action) {
		return nil
	}
	return errutil.Forbidden("%s", DeniedMessage(p.resourceType, resourceName, action)).WithName("PermissionDenied")
}
