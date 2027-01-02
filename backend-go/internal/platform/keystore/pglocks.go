package keystore

import "fmt"

const PgLockBootUpMigration int64 = 2023

const PgLockSuperAdminInit int64 = 2024

const PgLockSanitizedSchemaGeneration int64 = 2026

func PgLockEmailDomainCreationLock() int64 {
	return AdvisoryLockHashText("org-email-domain-creation")
}

func PgLockSecretRotationV2Creation(folderId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("secret-rotation-v2-creation:%s", folderId))
}

func PgLockCreateProject(orgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("create-project:%s", orgId))
}

func PgLockOrgInviteSeats(orgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("org-invite-seats:%s", orgId))
}

func PgLockCreateOrganization(userId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("create-organization:%s", userId))
}

func PgLockCreateFolder(envId string, projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("create-folder:%s-%s", envId, projectId))
}

func PgLockInstanceRelayConfigInit() int64 {
	return AdvisoryLockHashText("instance-relay-config-init")
}

func PgLockOrgGatewayV2Init(orgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("org-gateway-v2-init:%s", orgId))
}

func PgLockOrgRelayConfigInit(orgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("org-relay-config-init:%s", orgId))
}

func PgLockOrgKmipInit(orgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("org-kmip-init:%s", orgId))
}

func PgLockGatewayPamSessionKey(gatewayId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("gateway-pam-session-key:%s", gatewayId))
}

func PgLockIdentityLogin(identityId string, nonce string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("identity-login:%s:%s", identityId, nonce))
}

func PgLockPamResourceSshCaInit(resourceId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("pam-resource-ssh-ca-init:%s", resourceId))
}

func PgLockCreateGateway(orgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("create-gateway:%s", orgId))
}

func PgLockCreateAgentVaultProxy(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("create-agent-vault-proxy:%s", projectId))
}

func PgLockAgentVaultProxyPublicUrl(orgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("agent-vault-proxy-public-url:%s", orgId))
}

func PgLockAgentVaultAllowedApps(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("agent-vault-allowed-apps:%s", projectId))
}

func PgLockCreateAgentVaultVariable(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("create-agent-vault-variable:%s", projectId))
}

func PgLockCreateAgentVaultSkill(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("create-agent-vault-skill:%s", projectId))
}

func PgLockAgentVaultServiceNames(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("agent-vault-service-names:%s", projectId))
}

func PgLockCreateAgentVaultPersonalVariable(projectId string, ownerId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("create-agent-vault-personal-variable:%s:%s", projectId, ownerId))
}

func PgLockAgentVaultSessionChunkCounts(sessionId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("agent-vault-session-chunk-counts:%s", sessionId))
}

func PgLockClearAgentVaultPersonalValues(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("clear-agent-vault-personal-values:%s", projectId))
}

func PgLockAccessSharedSecret(sharedSecretId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("access-shared-secret:%s", sharedSecretId))
}

func PgLockScimGroupUpdate(groupId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("scim-group-update:%s", groupId))
}

func PgLockSecretScanningFindingLocations(resourceId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("secret-scanning-finding-locations:%s", resourceId))
}

func PgLockSecretScanningFindingValues(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("secret-scanning-finding-values:%s", projectId))
}

func PgLockOrgAccessReconcile(actorId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("org-access-reconcile:%s", actorId))
}

func PgLockOrgAccessReconcileScope(rootOrgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("org-access-reconcile-scope:%s", rootOrgId))
}

func PgLockLastAdminGuard(scope string, scopeId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("last-admin-guard:%s:%s", scope, scopeId))
}

func PgLockAuditReportRequest(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("audit-report-request:%s", projectId))
}

func PgLockOrgAuditReportRequest(orgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("audit-report-request:org:%s", orgId))
}

func PgLockOrgAgentProxyConfigInit(orgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("org-agent-proxy-config-init:%s", orgId))
}

func PgLockExternalGroupOrgRoleMappingUpdate(orgId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("external-group-org-role-mapping-update:%s", orgId))
}

func PgLockDeletePkiApplication(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("delete-pki-application:%s", projectId))
}

func PgLockDeleteCertificateAuthority(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("delete-certificate-authority:%s", projectId))
}

func PgLockDeletePkiSync(projectId string) int64 {
	return AdvisoryLockHashText(fmt.Sprintf("delete-pki-sync:%s", projectId))
}

// HashText is the TypeScript backend's `hashtext` (a djb2-xor variant, not Postgres's own hashtext). Advisory lock
// ids derived from it must match the ids TypeScript pods take for the same resource.
func HashText(text string) int32 {
	var result uint32
	for i := 0; i < len(text); i++ {
		result = ((result << 5) + result) ^ uint32(text[i])
	}
	return int32(result)
}

// AdvisoryLockHashText maps a lock name to a non-negative 31-bit advisory lock id.
func AdvisoryLockHashText(text string) int64 {
	hash := int64(HashText(text))
	if hash < 0 {
		hash = -hash
	}
	return hash % (1 << 31)
}
