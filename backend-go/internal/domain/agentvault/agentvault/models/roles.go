// Package models holds the Agent Vault roles, the permission vocabulary and what an actor reaches.
package models

import "github.com/infisical/api/internal/platform/permission/casl"

// Subjects of the Agent Vault project permission set.
const (
	SubAccessBundles = "agent-vault-access-bundles"
	SubSessions      = "agent-vault-sessions"
	SubProxies       = "agent-vault-proxies"
	SubSkills        = "agent-vault-skills"
	SubVariables     = "agent-vault-variables"
	SubHooks         = "agent-vault-hooks"

	SubMember         = "member"
	SubGroups         = "groups"
	SubIdentity       = "identity"
	SubRole           = "role"
	SubSettings       = "settings"
	SubProject        = "workspace"
	SubAuditLogs      = "audit-logs"
	SubAppConnections = "app-connections"
)

// Actions, shared by the subjects that name them.
const (
	ActionRead   = "read"
	ActionCreate = "create"
	ActionEdit   = "edit"
	ActionDelete = "delete"

	ActionManageMembers = "manage-members"

	ActionRevoke                   = "revoke"
	ActionReadAny                  = "read-any"
	ActionEditAny                  = "edit-any"
	ActionRevokeAny                = "revoke-any"
	ActionCreateWithInlineServices = "create-with-inline-services"
	ActionCreateWithInlineSkills   = "create-with-inline-skills"

	ActionReadValue  = "read-value"
	ActionIssueToken = "issue-token"

	ActionGrantPrivileges            = "grant-privileges"
	ActionAssignRole                 = "assign-role"
	ActionAssignAdditionalPrivileges = "assign-additional-privileges"
	ActionAssumePrivileges           = "assume-privileges"
	ActionGetToken                   = "get-token"
	ActionCreateToken                = "create-token"
	ActionDeleteToken                = "delete-token"
	ActionRevokeAuth                 = "revoke-auth"
	ActionEditAuth                   = "edit-auth"
	ActionConnect                    = "connect-app-connections"
)

// RoleAdmin is the built-in role that gets the admin rule set and reaches every bundle.
const RoleAdmin = "admin"

// RoleConsumer is the only role a grant on a bundle, service or skill holds.
const RoleConsumer = "consumer"

// RolesReachingEveryBundle follows the role, not a permission: queries lock and read the role rows that confer it.
var RolesReachingEveryBundle = []string{RoleAdmin}

func rule(subject string, actions ...string) casl.Rule {
	return casl.Rule{Action: actions, Subject: casl.StringList{subject}, ActionIsList: true}
}

// AdminRules is written out rather than aliased to the generic project admin: an Agent Vault admin has no business
// rotating CMEKs or minting service tokens.
func AdminRules() []casl.Rule {
	crud := []string{ActionRead, ActionEdit, ActionCreate, ActionDelete}
	return []casl.Rule{
		rule(SubAccessBundles, ActionRead, ActionCreate, ActionEdit, ActionDelete, ActionManageMembers),
		rule(SubSessions, ActionRead, ActionCreate, ActionEdit, ActionRevoke, ActionReadAny, ActionEditAny,
			ActionRevokeAny, ActionCreateWithInlineServices, ActionCreateWithInlineSkills),
		rule(SubProxies, ActionRead, ActionCreate, ActionEdit, ActionDelete, ActionIssueToken, ActionRevoke),
		rule(SubSkills, ActionRead, ActionCreate, ActionEdit, ActionDelete),
		rule(SubHooks, ActionRead, ActionCreate, ActionEdit, ActionDelete),
		rule(SubVariables, ActionRead, ActionCreate, ActionEdit, ActionDelete, ActionReadValue),
		rule(SubAppConnections, ActionRead, ActionCreate, ActionEdit, ActionDelete, ActionConnect),
		rule(SubMember, ActionCreate, ActionEdit, ActionDelete, ActionRead, ActionGrantPrivileges, ActionAssignRole,
			ActionAssignAdditionalPrivileges, ActionAssumePrivileges),
		rule(SubGroups, ActionCreate, ActionEdit, ActionDelete, ActionRead, ActionGrantPrivileges, ActionAssignRole),
		rule(SubIdentity, ActionCreate, ActionEdit, ActionDelete, ActionRead, ActionGrantPrivileges, ActionAssignRole,
			ActionAssignAdditionalPrivileges, ActionAssumePrivileges, ActionGetToken, ActionCreateToken,
			ActionDeleteToken, ActionRevokeAuth, ActionEditAuth),
		rule(SubRole, crud...),
		rule(SubSettings, crud...),
		rule(SubProject, ActionEdit, ActionDelete),
		rule(SubAuditLogs, ActionRead, ActionEdit),
	}
}

// MemberRules is deliberately narrower than PAM's member set: no directory reads, or any member could enumerate
// every person, group and machine identity in the product.
func MemberRules() []casl.Rule {
	return []casl.Rule{
		rule(SubAccessBundles, ActionRead),
		rule(SubSessions, ActionRead, ActionCreate, ActionEdit, ActionRevoke, ActionCreateWithInlineSkills),
		rule(SubProxies, ActionRead),
		rule(SubSkills, ActionRead),
		rule(SubHooks, ActionRead),
	}
}

// RulesFor gives the built-in admin the admin set and every other role, a custom one or an additional privilege
// included, the member set: Agent Vault only issues admin and member.
func RulesFor(isBuiltInAdmin bool) []casl.Rule {
	if isBuiltInAdmin {
		return AdminRules()
	}
	return MemberRules()
}
