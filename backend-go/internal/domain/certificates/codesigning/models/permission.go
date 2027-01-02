package models

import (
	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// ResourceType is the resource kind signer memberships are scoped to.
const ResourceType = "pki-signer"

// Action is something a signer role allows on a signer.
type Action string

const (
	ActionRead               Action = "read"
	ActionEdit               Action = "edit"
	ActionDelete             Action = "delete"
	ActionManageStatus       Action = "manage-status"
	ActionManageMembers      Action = "manage-members"
	ActionManagePolicy       Action = "manage-policy"
	ActionSign               Action = "sign"
	ActionRequestSign        Action = "request-sign"
	ActionPreApprove         Action = "pre-approve"
	ActionRevokeRequest      Action = "revoke-request"
	ActionReissueCertificate Action = "reissue-certificate"
	ActionRevokeCertificate  Action = "revoke-certificate"
	ActionExportCertificate  Action = "export-certificate"
)

// Role is a built-in signer role.
type Role string

const (
	RoleAdmin    Role = "admin"
	RoleOperator Role = "operator"
	RoleAuditor  Role = "auditor"
)

// ParseRole accepts only the built-in signer roles.
func ParseRole(slug string) (Role, bool) {
	switch Role(slug) {
	case RoleAdmin, RoleOperator, RoleAuditor:
		return Role(slug), true
	}
	return "", false
}

// Actions is what the role allows, in the order the TS role definitions list them.
func (r Role) Actions() []Action {
	switch r {
	case RoleAdmin:
		return []Action{
			ActionRead, ActionEdit, ActionDelete, ActionManageStatus, ActionManageMembers, ActionManagePolicy,
			ActionSign, ActionRequestSign, ActionPreApprove, ActionRevokeRequest, ActionReissueCertificate,
			ActionRevokeCertificate, ActionExportCertificate,
		}
	case RoleOperator:
		return []Action{ActionRead, ActionSign, ActionRequestSign, ActionExportCertificate}
	case RoleAuditor:
		return []Action{ActionRead, ActionExportCertificate}
	}
	return nil
}

// projectAdminActions is what a Certificate Manager project admin holds on every signer, with or without a role on it.
var projectAdminActions = []Action{ActionRead, ActionManageMembers}

// Grant is one active role the actor holds on the signer (directly or through a group).
type Grant struct {
	Slug   string
	Custom bool
}

// MembershipRole is one role on a signer membership as the permissions route shows it.
type MembershipRole struct {
	Role           string
	CustomRoleSlug *string
}

// Membership is one signer membership the actor holds (directly or through a group).
type Membership struct {
	ID         uuid.UUID
	UserID     *uuid.UUID
	IdentityID *uuid.UUID
	GroupID    *uuid.UUID
	Roles      []MembershipRole
}

// Access is what the actor holds on a signer and its project, as read from the access-control tables.
type Access struct {
	// Delegated is an OAuth-delegated token: signers define no OAuth scope rules, so it holds nothing.
	Delegated bool
	// ProjectAdmin is an active role slugged admin on the project.
	ProjectAdmin bool
	// ProjectMember is an active project role other than no-access.
	ProjectMember bool
	// SignerMember is any membership on the signer, even one whose roles all expired.
	SignerMember bool
	Grants       []Grant
	Memberships  []Membership
}

// Permission is the actor's effective permission on one signer.
type Permission struct {
	rules       [][]Action
	memberships []Membership
}

// ResolvePermission merges the actor's signer roles with the project-admin fallback, or refuses an actor that is
// neither a member of the signer nor a project admin.
func ResolvePermission(access Access) (*Permission, error) {
	if access.Delegated {
		return &Permission{}, nil
	}
	if access.SignerMember {
		perm := &Permission{memberships: access.Memberships}
		for _, grant := range access.Grants {
			actions, err := grantActions(grant)
			if err != nil {
				return nil, err
			}
			perm.rules = append(perm.rules, actions)
		}
		if access.ProjectAdmin {
			perm.rules = append(perm.rules, projectAdminActions)
		}
		return perm, nil
	}
	if access.ProjectAdmin && access.ProjectMember {
		return &Permission{rules: [][]Action{projectAdminActions}}, nil
	}
	return nil, errutil.Forbidden("You are not a member of this %s.", ResourceType).WithName("PermissionDenied")
}

func grantActions(grant Grant) ([]Action, error) {
	if grant.Custom {
		return nil, errutil.BadRequest("Custom resource-level roles are not supported yet")
	}
	role, ok := ParseRole(grant.Slug)
	if !ok {
		return nil, errutil.NotFound("Signer role '%s' not found", grant.Slug).WithName("SignerRoleInvalid")
	}
	return role.Actions(), nil
}

// Can reports whether any held rule allows the action.
func (p *Permission) Can(action Action) bool {
	for _, rule := range p.rules {
		for _, allowed := range rule {
			if allowed == action {
				return true
			}
		}
	}
	return false
}

// Assert refuses an action no held rule allows.
func (p *Permission) Assert(action Action) error {
	if p.Can(action) {
		return nil
	}
	return errutil.PermissionDenied(string(action), ResourceType, []any{})
}

// Rules returns the held rules as CASL rules, in merge order.
func (p *Permission) Rules() []casl.Rule {
	rules := make([]casl.Rule, 0, len(p.rules))
	for _, actions := range p.rules {
		names := make(casl.StringList, len(actions))
		for i, action := range actions {
			names[i] = string(action)
		}
		rules = append(rules, casl.Rule{Action: names, Subject: casl.StringList{ResourceType}, ActionIsList: true})
	}
	return rules
}

func (p *Permission) Memberships() []Membership { return p.memberships }
