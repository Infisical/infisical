// Package models holds the PAM permission vocabulary: resource actions, the product and resource roles,
// and the permission an actor holds on a folder or account.
// Spec: backend/src/domains/pam/pam/ce/models/permissions/pam-roles.ts, pam-resource-roles.ts.
package models

import (
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// Subject is the only CASL subject PAM resource rules use.
const Subject = "pam-resource"

type Action string

const (
	ActionReadFolder        Action = "read-folder"
	ActionEditFolder        Action = "edit-folder"
	ActionDeleteFolder      Action = "delete-folder"
	ActionReadAccounts      Action = "read-accounts"
	ActionCreateAccounts    Action = "create-accounts"
	ActionEditAccounts      Action = "edit-accounts"
	ActionDeleteAccounts    Action = "delete-accounts"
	ActionLaunchSessions    Action = "launch-sessions"
	ActionViewSessions      Action = "view-sessions"
	ActionTerminateSessions Action = "terminate-sessions"
	ActionViewCredentials   Action = "view-credentials"
	ActionApproveRequests   Action = "approve-requests"
	ActionRevokeGrants      Action = "revoke-grants"
	ActionManagePolicies    Action = "manage-policies"
	ActionManageRotation    Action = "manage-rotation"
	ActionManageMembers     Action = "manage-members"
	ActionViewAuditLogs     Action = "view-audit-logs"
)

// Actions lists every action in the order the TS enum declares them.
var Actions = []Action{
	ActionReadFolder, ActionEditFolder, ActionDeleteFolder, ActionReadAccounts, ActionCreateAccounts,
	ActionEditAccounts, ActionDeleteAccounts, ActionLaunchSessions, ActionViewSessions, ActionTerminateSessions,
	ActionViewCredentials, ActionApproveRequests, ActionRevokeGrants, ActionManagePolicies, ActionManageRotation,
	ActionManageMembers, ActionViewAuditLogs,
}

// ActionNames are the actions as strings, for an enum validation issue.
func ActionNames() []string {
	out := make([]string, len(Actions))
	for i, a := range Actions {
		out[i] = string(a)
	}
	return out
}

func ParseAction(s string) (Action, bool) {
	for _, a := range Actions {
		if string(a) == s {
			return a, true
		}
	}
	return "", false
}

// ProductRole is a PAM product membership role, stored as the project membership role slug.
type ProductRole string

const (
	ProductRoleAdmin  ProductRole = "admin"
	ProductRoleMember ProductRole = "member"
)

var ProductRoles = []ProductRole{ProductRoleAdmin, ProductRoleMember}

func ParseProductRole(s string) (ProductRole, error) {
	for _, r := range ProductRoles {
		if string(r) == s {
			return r, nil
		}
	}
	return "", errutil.BadRequest("Invalid product role '%s'. Expected: %s", s, joinRoles(ProductRoles))
}

// ResourceRole is a role held on a folder or an account. A folder role and an account role mean the same.
type ResourceRole string

const (
	ResourceRoleAdmin     ResourceRole = "admin"
	ResourceRoleOperator  ResourceRole = "operator"
	ResourceRoleConnector ResourceRole = "connector"
	ResourceRoleAuditor   ResourceRole = "auditor"
)

var ResourceRoles = []ResourceRole{ResourceRoleAdmin, ResourceRoleOperator, ResourceRoleConnector, ResourceRoleAuditor}

func ParseResourceRole(s string) (ResourceRole, error) {
	for _, r := range ResourceRoles {
		if string(r) == s {
			return r, nil
		}
	}
	return "", errutil.BadRequest("Invalid resource role '%s'. Expected: %s", s, joinRoles(ResourceRoles))
}

func joinRoles[T ~string](roles []T) string {
	parts := make([]string, len(roles))
	for i, r := range roles {
		parts[i] = string(r)
	}
	return strings.Join(parts, ", ")
}

// Actions returns what the role grants, in declaration order.
func (r ResourceRole) Actions() []Action {
	switch r {
	case ResourceRoleAdmin:
		return Actions
	case ResourceRoleOperator:
		return []Action{ActionReadFolder, ActionReadAccounts, ActionLaunchSessions, ActionViewCredentials}
	case ResourceRoleConnector:
		return []Action{ActionReadFolder, ActionReadAccounts, ActionLaunchSessions}
	case ResourceRoleAuditor:
		return []Action{ActionReadFolder, ActionReadAccounts, ActionViewSessions, ActionViewAuditLogs}
	}
	return nil
}

func (r ResourceRole) Allows(action Action) bool {
	for _, a := range r.Actions() {
		if a == action {
			return true
		}
	}
	return false
}

// SlugAllows is true when slug is a PAM resource role granting action. Unknown slugs grant nothing.
func SlugAllows(slug string, action Action) bool {
	role, err := ParseResourceRole(slug)
	return err == nil && role.Allows(action)
}

// RoleFor resolves a held slug. PAM issues no custom role, so any other slug, "custom" included, is refused.
func RoleFor(slug string) (ResourceRole, error) {
	role, err := ParseResourceRole(slug)
	if err != nil {
		return "", errutil.NotFound("PAM role '%s' not found", slug).WithName("PamRoleInvalid")
	}
	return role, nil
}

// ResourceType is the scopeResourceType of a PAM resource membership.
type ResourceType string

const (
	ResourceFolder  ResourceType = "pam-folder"
	ResourceAccount ResourceType = "pam-account"
)

// Label is the word the membership errors use for the resource.
func (t ResourceType) Label() string {
	if t == ResourceFolder {
		return "folder"
	}
	return "account"
}

// ActionFilter selects memberships whose roles grant all of AllOf and any of AnyOf.
type ActionFilter struct {
	AllOf []Action
	AnyOf []Action
}

func (f ActionFilter) Allows(slug string) bool {
	for _, a := range f.AllOf {
		if !SlugAllows(slug, a) {
			return false
		}
	}
	if len(f.AnyOf) == 0 {
		return true
	}
	for _, a := range f.AnyOf {
		if SlugAllows(slug, a) {
			return true
		}
	}
	return false
}
