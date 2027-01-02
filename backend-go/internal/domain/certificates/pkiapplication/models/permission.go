package models

import (
	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// ResourceType is the memberships.scopeResourceType of an application membership.
const ResourceType = "certificate-application"

// Subjects of the application permission (ApplicationPermissionSub).
const (
	SubApplication               = "certificate-application"
	SubApplicationEnrollment     = "certificate-application-enrollment"
	SubApprovalPolicies          = "approval-policies"
	SubCertificates              = "certificates"
	SubCertificateInventoryViews = "certificate-inventory-views"
	SubPkiSyncs                  = "pki-syncs"
	SubPkiAlerts                 = "pki-alerts"
	SubApprovalRequests          = "approval-requests"
	SubApprovalRequestGrants     = "approval-request-grants"
	SubMember                    = "member"
	SubCertificateProfiles       = "certificate-profiles"
)

// Actions on SubApplication.
const (
	ActionRead           = "read"
	ActionEdit           = "edit"
	ActionDelete         = "delete"
	ActionManageProfiles = "manage-profiles"
)

// Built-in application roles.
const (
	RoleAdmin    = "admin"
	RoleOperator = "operator"
	RoleAuditor  = "auditor"
)

// OAuth scopes a delegated token can carry for Certificate Manager.
const (
	OAuthScopeCertificateManagerRead  = "certificate-manager:read"
	OAuthScopeCertificateManagerWrite = "certificate-manager:write"
)

func can(subject string, actions ...string) casl.Rule {
	return casl.Rule{Action: actions, Subject: casl.StringList{subject}, ActionIsList: true}
}

var crud = []string{"read", "create", "edit", "delete"}

var adminRules = []casl.Rule{
	can(SubApplication, ActionRead, ActionEdit, ActionDelete),
	can(SubApplicationEnrollment, "read", "edit", "reveal-acme-eab-secret", "rotate-acme-eab-secret", "generate-scep-challenge"),
	can(SubApprovalPolicies, crud...),
	can(SubCertificates, "read", "list", "create", "edit", "delete", "read-private-key", "import"),
	can(SubCertificateInventoryViews, crud...),
	can(SubPkiSyncs, "read", "list", "create", "edit", "delete", "sync-certificates", "import-certificates",
		"remove-certificates", "set-post-sync-command", "set-health-check-command", "set-target-host"),
	can(SubPkiAlerts, crud...),
	can(SubApprovalRequests, "read", "create"),
	can(SubApprovalRequestGrants, "read", "revoke"),
	can(SubMember, "read", "create", "edit", "delete", "grant-privileges", "assign-role"),
	can(SubCertificateProfiles, "read", "issue-cert"),
}

var operatorRules = []casl.Rule{
	can(SubApplication, ActionRead),
	can(SubApplicationEnrollment, "read", "generate-scep-challenge"),
	can(SubApprovalPolicies, "read"),
	can(SubCertificates, "read", "list", "create", "edit", "request-revocation", "request-deletion", "read-private-key", "import"),
	can(SubCertificateInventoryViews, crud...),
	can(SubPkiSyncs, "read", "list", "sync-certificates"),
	can(SubPkiAlerts, "read"),
	can(SubApprovalRequests, "read", "create"),
	can(SubApprovalRequestGrants, "read"),
	can(SubCertificateProfiles, "read", "issue-cert"),
}

var auditorRules = []casl.Rule{
	can(SubApplication, ActionRead),
	can(SubApplicationEnrollment, "read"),
	can(SubApprovalPolicies, "read"),
	can(SubCertificates, "read", "list"),
	can(SubCertificateInventoryViews, "read"),
	can(SubPkiSyncs, "read", "list"),
	can(SubPkiAlerts, "read"),
	can(SubApprovalRequests, "read"),
	can(SubApprovalRequestGrants, "read"),
	can(SubCertificateProfiles, "read"),
}

// projectAdminRules is what a project admin gets on an application with no role on it, and on top of
// the roles it holds.
var projectAdminRules = []casl.Rule{
	can(SubApplication, ActionRead, ActionManageProfiles),
	can(SubMember, "read", "create", "edit", "delete", "grant-privileges", "assign-role"),
	can(SubCertificates, "read", "list"),
}

var oauthScopeRules = map[string][]casl.SubjectActions{
	OAuthScopeCertificateManagerRead: {
		{Subject: SubApplication, Actions: []string{ActionRead}},
		{Subject: SubCertificates, Actions: []string{"read"}},
		{Subject: SubPkiSyncs, Actions: []string{"read"}},
	},
	OAuthScopeCertificateManagerWrite: {
		{Subject: SubApplication, Actions: []string{ActionEdit, ActionDelete}},
		{Subject: SubApplicationEnrollment, Actions: []string{"edit"}},
		{Subject: SubCertificates, Actions: []string{"create", "edit", "delete", "request-revocation", "request-deletion", "read-private-key"}},
		{Subject: SubCertificateProfiles, Actions: []string{"issue-cert"}},
		{Subject: SubPkiSyncs, Actions: []string{"create", "delete", "set-target-host"}},
	},
}

// IsBuiltInRole reports whether slug names a built-in application role.
func IsBuiltInRole(slug string) bool {
	return slug == RoleAdmin || slug == RoleOperator || slug == RoleAuditor
}

func rulesForRole(role HeldRole) ([]casl.Rule, error) {
	if role.Custom {
		return nil, errutil.BadRequest("Custom resource-level roles are not supported yet")
	}
	switch role.Slug {
	case RoleAdmin:
		return adminRules, nil
	case RoleOperator:
		return operatorRules, nil
	case RoleAuditor:
		return auditorRules, nil
	}
	return nil, errutil.NotFound("Application role '%s' not found", role.Slug).WithName("ApplicationRoleInvalid")
}

// HeldRole is a role in force on a membership: a built-in slug, or a custom role.
type HeldRole struct {
	Slug   string
	Custom bool
}

// MembershipRole is a role of a membership as the permissions endpoint shows it.
type MembershipRole struct {
	Role           string
	CustomRoleSlug *string
}

// Membership is an application membership the actor holds, directly or through a group.
type Membership struct {
	ID              uuid.UUID
	ActorUserID     *uuid.UUID
	ActorIdentityID *uuid.UUID
	ActorGroupID    *uuid.UUID
	Roles           []MembershipRole
}

// Grants is what an actor holds on one application: its memberships, and the roles of them in force.
type Grants struct {
	Memberships []Membership
	ActiveRoles []HeldRole
}

// PermissionInput is everything an application permission is built from.
type PermissionInput struct {
	Grants Grants
	// IsProjectAdmin is true when the actor holds the admin role in the project, built-in or a custom
	// role slugged admin.
	IsProjectAdmin bool
	// IsProjectMember is true when the actor holds a project role in force other than no-access.
	IsProjectMember bool
	// OAuthScopes is set for a delegated OAuth token; only what the scopes list is kept.
	OAuthScopes []string
	Delegated   bool
}

// Permission is what the actor may do on one application.
type Permission struct {
	Rules       []casl.Rule
	Memberships []Membership
}

// NewPermission builds the application permission: the roles held on the application merged, the
// project-admin rules after them for a project admin, and for an actor with no role on it the
// project-admin rules alone when it is a project admin. Anyone else is refused.
func NewPermission(in PermissionInput) (*Permission, error) {
	var rules []casl.Rule
	switch {
	case len(in.Grants.Memberships) > 0:
		sets := make([][]casl.Rule, 0, len(in.Grants.ActiveRoles))
		for _, role := range in.Grants.ActiveRoles {
			roleRules, err := rulesForRole(role)
			if err != nil {
				return nil, err
			}
			sets = append(sets, roleRules)
		}
		rules = casl.MergeRules(sets...)
		if in.IsProjectAdmin {
			rules = append(rules, projectAdminRules...)
		}
	case in.IsProjectAdmin && in.IsProjectMember:
		rules = append(rules, projectAdminRules...)
	default:
		return nil, errutil.Forbidden("You are not a member of this %s.", ResourceType)
	}
	if in.Delegated {
		var allowlist []casl.SubjectActions
		for _, scope := range in.OAuthScopes {
			allowlist = append(allowlist, oauthScopeRules[scope]...)
		}
		rules = casl.NarrowRules(rules, allowlist)
	}
	return &Permission{Rules: rules, Memberships: in.Grants.Memberships}, nil
}
