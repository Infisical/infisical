package reqctx

// Key builders for Memoize, kept in one place so call sites cannot drift
// (backend/src/lib/request-context/memo-keys.ts).

func ProjectFindByIDKey(projectID string) string { return "project:findById:" + projectID }

func FolderSecretPathKey(projectID, folderID string) string {
	return "folder:secretPath:" + projectID + ":" + folderID
}

func SecretChangePolicyFindByIDKey(policyID string) string {
	return "secret-change-policy:findById:" + policyID
}

func UserGroupMembershipsInOrgKey(userID, orgID string) string {
	return "user-group-memberships:" + orgID + ":" + userID
}

func GroupMembersKey(groupID string) string { return "group:members:" + groupID }

// AuditLogSettingsKey takes an empty projectID for org-level settings.
func AuditLogSettingsKey(orgID, projectID string) string {
	return "audit-log-settings:" + orgID + ":" + projectID
}

func LicensePlanKey(orgID string) string { return "license:plan:" + orgID }

func AuditLogOrgConfigKey(orgID string) string { return "audit-log-config:org:" + orgID }

func AuditLogProjectConfigKey(projectID string) string {
	return "audit-log-config:project:" + projectID
}

func AuditLogEventClassesKey(orgID, projectID string) string {
	return "audit-log-config:event-classes:" + orgID + ":" + projectID
}

func UserFindByIDKey(userID string) string { return "user:findById:" + userID }

func IdentityFindByIDKey(identityID string) string { return "identity:findById:" + identityID }

func OrgFindByIDKey(orgID string) string { return "org:findById:" + orgID }

func OrgFindOrgByIDKey(orgID string) string { return "org:findOrgById:" + orgID }

func OrgFindRootOrgDetailsKey(orgID string) string { return "org:findRootOrgDetails:" + orgID }
