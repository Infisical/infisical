// Key names are shared with pods still running the TypeScript backend, so every format string here must stay
// byte-identical to backend/src/keystore/keystore.ts.
package keystore

import (
	"fmt"
	"strings"
	"time"
)

const SecretManagerCachePrefix = "secret-manager"

const PrefixSecretReplication = "secret-replication-import-lock"

func PrefixSecretImportReplicationRunning(secretImportId string) string {
	return fmt.Sprintf("secret-import-replication-running-%v", secretImportId)
}

func PrefixSmtpOAuthRefreshLock(seedFingerprint string) string {
	return fmt.Sprintf("smtp-oauth-refresh-lock-%v", seedFingerprint)
}

func PrefixFolderTreeCheckpoint(envId string) string {
	return fmt.Sprintf("folder-tree-checkpoint-%v", envId)
}

func PrefixWaitUntilReadyProjectEnvironmentOperation(projectId string) string {
	return fmt.Sprintf("wait-until-ready-project-environments-operation-%v", projectId)
}

func PrefixProjectEnvironmentLock(projectId string) string {
	return fmt.Sprintf("project-environment-lock-%v", projectId)
}

func PrefixCreateFolderLock(envId string) string {
	return fmt.Sprintf("create-folder-lock-%v", envId)
}

func PrefixSyncSecretIntegrationLock(projectId string, environmentSlug string, secretPath string) string {
	return fmt.Sprintf("sync-integration-mutex-%v-%v-%v", projectId, environmentSlug, secretPath)
}

func PrefixSyncSecretIntegrationLastRunTimestamp(projectId string, environmentSlug string, secretPath string) string {
	return fmt.Sprintf("sync-integration-last-run-%v-%v-%v", projectId, environmentSlug, secretPath)
}

func PrefixSecretSyncLock(syncId string) string {
	return fmt.Sprintf("secret-sync-mutex-%v", syncId)
}

func PrefixCloudflareWorkerVersionLock(accountId string, scriptId string) string {
	return fmt.Sprintf("cloudflare-worker-version-mutex-%v-%v", accountId, scriptId)
}

func PrefixPkiSyncLock(syncId string) string {
	return fmt.Sprintf("pki-sync-mutex-%v", syncId)
}

func PrefixPkiSyncFilterLock(syncId string) string {
	return fmt.Sprintf("pki-sync-filter-mutex-%v", syncId)
}

func PrefixSignerCertificateLock(signerId string) string {
	return fmt.Sprintf("signer-certificate-mutex-%v", signerId)
}

func PrefixAcmeDnsRecordLock(connectionId string, zoneId string, recordName string) string {
	return fmt.Sprintf("acme-dns-record-mutex-%v-%v-%v", connectionId, strings.ToLower(zoneId), strings.ToLower(recordName))
}

func PrefixDigiCertDomainValidationLock(organizationId int64, domain string) string {
	return fmt.Sprintf("digicert-domain-validation-mutex-%v-%v", organizationId, strings.ToLower(domain))
}

func PrefixDigiCertPersistentTxtRecordLock(provider string, zoneId string) string {
	return fmt.Sprintf("digicert-persistent-txt-record-mutex-%v-%v", provider, strings.ToLower(zoneId))
}

func PrefixLdapHostLogin(fingerprint string) string {
	return fmt.Sprintf("ldap-host-login-%v", fingerprint)
}

func PrefixLdapDirectoryMachines(connectionId string, search string, limit int64) string {
	return fmt.Sprintf("ldap-directory-machines-%v-%v-%v", connectionId, limit, search)
}

func PrefixSecretRotationLock(rotationId string) string {
	return fmt.Sprintf("secret-rotation-v2-mutex-%v", rotationId)
}

func PrefixStripeConnectionRefreshLock(connectionId string) string {
	return fmt.Sprintf("stripe-connection-refresh-mutex-%v", connectionId)
}

func PrefixPamAccountRotationLock(accountId string) string {
	return fmt.Sprintf("pam-account-rotation-mutex-%v", accountId)
}

func PrefixOidcIssuerKeyRotationLock(orgId string) string {
	return fmt.Sprintf("oidc-issuer-key-rotation-mutex-%v", orgId)
}

func PrefixOidcIssuerJwks(orgId string) string {
	return fmt.Sprintf("oidc-issuer-jwks:%v", orgId)
}

func PrefixCmekPublicJwks(keyId string) string {
	return fmt.Sprintf("cmek-public-jwks:%v", keyId)
}

func PrefixSecretScanningFullScanLease(resourceId string) string {
	return fmt.Sprintf("secret-scanning-v2-full-scan-lease-%v", resourceId)
}

func PrefixSecretScanningDataSourceLock(dataSourceId string) string {
	return fmt.Sprintf("secret-scanning-v2-data-source-mutex-%v", dataSourceId)
}

func PrefixIdentityLockoutLock(lockoutKey string) string {
	return fmt.Sprintf("identity-lockout-lock-%v", lockoutKey)
}

func PrefixCaOrderCertificateForSubscriberLock(subscriberId string) string {
	return fmt.Sprintf("ca-order-certificate-for-subscriber-lock-%v", subscriberId)
}

func PrefixCaCrlRebuildLock(caId string) string {
	return fmt.Sprintf("ca-crl-rebuild-lock-%v", caId)
}

func PrefixSecretSyncLastRunTimestamp(syncId string) string {
	return fmt.Sprintf("secret-sync-last-run-%v", syncId)
}

func PrefixIdentityAccessTokenStatusUpdate(identityAccessTokenId string) string {
	return fmt.Sprintf("identity-access-token-status:%v", identityAccessTokenId)
}

func PrefixIdentityTokenUsesRemaining(identityId string, jti string) string {
	return fmt.Sprintf("identity-token-uses-remaining:%v:%v", identityId, jti)
}

func PrefixIdentityRevocationVersion(identityId string) string {
	return fmt.Sprintf("identity-revocation-version:%v", identityId)
}

func PrefixIdentityRevocationVerdict(identityId string, fingerprint string) string {
	return fmt.Sprintf("identity-revocation-verdict:%v:%v", identityId, fingerprint)
}

func PrefixIdentityTrustedIps(identityId string, authMethod string) string {
	return fmt.Sprintf("identity-trusted-ips:%v:%v", identityId, authMethod)
}

func PrefixIdentityUaClientSecretUsageDebounce(clientSecretId string) string {
	return fmt.Sprintf("identity-ua-client-secret-usage-debounce:%v", clientSecretId)
}

func PrefixIdentityLastLoginDebounce(identityId string) string {
	return fmt.Sprintf("identity-last-login-debounce:%v", identityId)
}

func PrefixIdentityLoginRootOrg(identityId string) string {
	return fmt.Sprintf("identity-login-root-org:%v", identityId)
}

func PrefixPamAiGenerationsByUser(userId string) string {
	return fmt.Sprintf("pam-ai-generations:user:%v", userId)
}

func PrefixPamAiGenerationsByOrg(orgId string) string {
	return fmt.Sprintf("pam-ai-generations:org:%v", orgId)
}

func PrefixIdentityLoginRateLimit(scope string, route string, ip string) string {
	return fmt.Sprintf("identity-login-rate-limit:%v:%v:%v", scope, route, ip)
}

func PrefixSpiffeKidMissRefresh(configId string) string {
	return fmt.Sprintf("spiffe-kid-miss-refresh:%v", configId)
}

func PrefixProxiedServiceUsageDebounce(serviceId string) string {
	return fmt.Sprintf("proxied-service-usage-debounce:%v", serviceId)
}

func PrefixServiceTokenStatusUpdate(serviceTokenId string) string {
	return fmt.Sprintf("service-token-status:%v", serviceTokenId)
}

func PrefixGatewayReportedLoad(gatewayId string) string {
	return fmt.Sprintf("gateway-reported-load:{gw-pool}:%v", gatewayId)
}

func PrefixGatewayLoadReservation(gatewayId string) string {
	return fmt.Sprintf("gateway-reservation:{gw-pool}:%v", gatewayId)
}

func PrefixGatewaySuspect(gatewayId string) string {
	return fmt.Sprintf("gateway-suspect:{gw-pool}:%v", gatewayId)
}

func PrefixActiveSSEConnectionsSet(projectId string, identityId string) string {
	return fmt.Sprintf("sse-connections:%v:%v", projectId, identityId)
}

func PrefixActiveSSEConnections(projectId string, identityId string, connectionId string) string {
	return fmt.Sprintf("sse-connections:%v:%v:%v", projectId, identityId, connectionId)
}

const PrefixRecentAnnouncements = "announcements:recent"

func PrefixProjectFolderPermissionVersion(projectId string) string {
	return fmt.Sprintf("project-folder-permission-version:%v", projectId)
}

func PrefixProjectFolderAccessMarker(projectId string, rosterVersion string, folderId string, actorType string, page string) string {
	return fmt.Sprintf("project-folder-access-marker:%v:%v:%v:%v:%v", projectId, rosterVersion, folderId, actorType, page)
}

func PrefixProjectFolderAccessData(projectId string, folderId string, actorType string, page string) string {
	return fmt.Sprintf("project-folder-access-data:%v:%v:%v:%v", projectId, folderId, actorType, page)
}

func PrefixProjectFolderAccessRosterVersion(projectId string) string {
	return fmt.Sprintf("project-folder-access-roster-version:%v", projectId)
}

func PrefixPkiAcmeNonce(nonce string) string {
	return fmt.Sprintf("pki-acme-nonce:%v", nonce)
}

func PrefixMicrosoftAutoenrollmentReplay(servicePrincipalName string, replayKey string) string {
	return fmt.Sprintf("microsoft-autoenrollment-replay:%v:%v", servicePrincipalName, replayKey)
}

func PrefixMicrosoftAutoenrollmentServerChannelBindings(instanceEndpoint string) string {
	return fmt.Sprintf("microsoft-autoenrollment-server-channel-bindings:%v", instanceEndpoint)
}

func PrefixMicrosoftAutoenrollmentServerChannelBindingsRefreshLock(instanceEndpoint string) string {
	return fmt.Sprintf("microsoft-autoenrollment-server-channel-bindings-refresh-lock:%v", instanceEndpoint)
}

func PrefixMicrosoftAutoenrollmentServerChannelBindingsLearnFailed(instanceEndpoint string) string {
	return fmt.Sprintf("microsoft-autoenrollment-server-channel-bindings-learn-failed:%v", instanceEndpoint)
}

func PrefixMicrosoftAutoenrollmentServerChannelBindingsLastFailure(instanceEndpoint string) string {
	return fmt.Sprintf("microsoft-autoenrollment-server-channel-bindings-last-failure:%v", instanceEndpoint)
}

func PrefixScepIntuneAccess(connectionId string, connectionUpdatedAt time.Time) string {
	return fmt.Sprintf("scep-intune-access:%v:%v", connectionId, connectionUpdatedAt.UnixMilli())
}

func PrefixMfaSession(mfaSessionId string) string {
	return fmt.Sprintf("mfa-session:%v", mfaSessionId)
}

func PrefixMfaCodeResendCooldown(userId string) string {
	return fmt.Sprintf("mfa-code-resend-cooldown:%v", userId)
}

func PrefixWebAuthnChallenge(userId string) string {
	return fmt.Sprintf("webauthn-challenge:%v", userId)
}

func PrefixUserMfaLockoutLock(userId string) string {
	return fmt.Sprintf("user-mfa-lockout-lock:%v", userId)
}

func PrefixUserMfaUnlockEmailSent(userId string) string {
	return fmt.Sprintf("user-mfa-unlock-email-sent:%v", userId)
}

func PrefixUserStepUpMfaAttempts(userId string) string {
	return fmt.Sprintf("user-step-up-mfa-attempts:%v", userId)
}

func PrefixUserStepUpMfaLockout(userId string) string {
	return fmt.Sprintf("user-step-up-mfa-lockout:%v", userId)
}

func PrefixRecentMfaAuth(userId string, tokenVersionId string) string {
	return fmt.Sprintf("recent-mfa-auth:%v:%v", userId, tokenVersionId)
}

func PrefixUsedTotpCode(userId string, code string) string {
	return fmt.Sprintf("used-totp-code:%v:%v", userId, code)
}

func PrefixUsedAccountRecoveryToken(userId string, jti string) string {
	return fmt.Sprintf("used-account-recovery-token:%v:%v", userId, jti)
}

func PrefixOauthAuthorizationCode(code string) string {
	return fmt.Sprintf("oauth-authorization-code:%v", code)
}

func PrefixProjectSSEConnectionSlots(projectId string) string {
	return fmt.Sprintf("project-sse-connection-slots:%v", projectId)
}

func PrefixProjectDeleteLock(projectId string) string {
	return fmt.Sprintf("project-delete-lock-%v", projectId)
}

func PrefixHoneyTokenCreateLock(orgId string) string {
	return fmt.Sprintf("honey-token-create-lock-%v", orgId)
}

func PrefixTelemetryIdentifyIdentity(dedupKey string) string {
	return fmt.Sprintf("telemetry-identify-identity:%v", dedupKey)
}

func PrefixTelemetryGroupIdentify(orgId string) string {
	return fmt.Sprintf("telemetry-group-identify:%v", orgId)
}

func PrefixTelemetryAuditLogsViewed(orgId string, distinctId string) string {
	return fmt.Sprintf("telemetry-audit-logs-viewed:%v:%v", orgId, distinctId)
}

func PrefixTelemetryIdentify(distinctId string) string {
	return fmt.Sprintf("telemetry-identify:%v", distinctId)
}

func PrefixTelemetryAgentVaultMcpSessionActive(sessionId string, day string) string {
	return fmt.Sprintf("telemetry-agent-vault-mcp-session-active:%v:%v", sessionId, day)
}

func PrefixTelemetryAgentVaultProxyUsageReport(reportId string) string {
	return fmt.Sprintf("telemetry-agent-vault-proxy-usage-report:%v", reportId)
}

const PrefixTelemetryPamOrgUsageReportedOrgs = "telemetry-pam-org-usage-reported-orgs"

const PrefixTelemetryGatewayOrgUsageReportedOrgs = "telemetry-gateway-org-usage-reported-orgs"

func PrefixSecretDalVersion(projectId string) string {
	return fmt.Sprintf("%v:%v:secrets_v2-dal-version", SecretManagerCachePrefix, projectId)
}

func PrefixSecretEtag(projectId string, dayStamp string) string {
	return fmt.Sprintf("secret-etag:%v:%v", projectId, dayStamp)
}

func PrefixSecretsOrgBudget(rootOrgId string) string {
	return fmt.Sprintf("secrets-org-budget:%v", rootOrgId)
}

func PrefixPamAwsIamAccessKeyId(sessionId string) string {
	return fmt.Sprintf("pam-aws-iam-access-key-id:%v", sessionId)
}

func PrefixPamDefaultProject(orgId string) string {
	return fmt.Sprintf("pam-default-project:%v", orgId)
}

func PrefixPamPostgresRecordingBytesByOrg(rootOrgId string) string {
	return fmt.Sprintf("pam-postgres-recording-bytes-org:%v", rootOrgId)
}

func PrefixPamPostgresRecordingBytesBySession(sessionId string) string {
	return fmt.Sprintf("pam-postgres-recording-bytes-session:%v", sessionId)
}

func PrefixAgentVaultSessionLogFeed(sessionId string) string {
	return fmt.Sprintf("agent-vault-session-log-feed:%v", sessionId)
}

func PrefixAgentVaultOauthAuthorization(authorizationId string) string {
	return fmt.Sprintf("agent-vault-oauth-authorization:%v", authorizationId)
}

func PrefixAgentVaultOauthAuthorizationCompleteLock(authorizationId string) string {
	return fmt.Sprintf("agent-vault-oauth-authorization:%v:complete", authorizationId)
}

func PrefixAgentVaultOauthRefreshLock(serviceId string) string {
	return fmt.Sprintf("agent-vault-oauth-refresh-lock:%v", serviceId)
}

func PrefixAgentVaultOauthPersonalRefreshLock(serviceId string, ownerId string) string {
	return fmt.Sprintf("agent-vault-oauth-refresh-lock:%v:%v", serviceId, ownerId)
}

func PrefixAgentVaultOauthVariableRefreshLock(variableId string) string {
	return fmt.Sprintf("agent-vault-oauth-refresh-lock:variable:%v", variableId)
}

func PrefixObjectStorageDailyBytes(orgId string, day string) string {
	return fmt.Sprintf("object-storage:daily-bytes:%v:%v", orgId, day)
}

func PrefixOrgInviteDailyCount(orgId string, day string) string {
	return fmt.Sprintf("org-invite:daily-count:%v:%v", orgId, day)
}

func PrefixCertDashboardStats(projectId string) string {
	return fmt.Sprintf("cert-dashboard-stats:%v", projectId)
}

func PrefixOrgSecretScanningFindingsCount(orgId string) string {
	return fmt.Sprintf("org-secret-scanning-findings-count:%v", orgId)
}

func PrefixCertActivityTrend(projectId string, rangeKey string) string {
	return fmt.Sprintf("cert-activity-trend:%v:%v", projectId, rangeKey)
}

func PrefixCertPqcTrend(projectId string, rangeKey string) string {
	return fmt.Sprintf("cert-pqc-trend:%v:%v", projectId, rangeKey)
}

func PrefixSigningActivityBySigner(projectId string, rangeKey string, orderBy string, orderDirection string) string {
	return fmt.Sprintf("signing-activity-by-signer:%v:%v:%v:%v", projectId, rangeKey, orderBy, orderDirection)
}

func PrefixRefreshTokenGrace(sessionId string, refreshVersion int64) string {
	return fmt.Sprintf("refresh-token-grace:%v:%v", sessionId, refreshVersion)
}

func PrefixEmailSignupOtpHash(hash string) string {
	return fmt.Sprintf("email-signup-otp:%v:hash", hash)
}

func PrefixEmailSignupOtpLock(hash string) string {
	return fmt.Sprintf("email-signup-otp:%v:lock", hash)
}

func PrefixEmailDispatchCooldown(purpose string, mailboxHash string) string {
	return fmt.Sprintf("email-dispatch:%v:%v:cd", purpose, mailboxHash)
}

func PrefixEmailDispatchMailboxSends(purpose string, mailboxHash string) string {
	return fmt.Sprintf("email-dispatch:%v:%v:sends", purpose, mailboxHash)
}

func PrefixEmailDispatchSourceProbe(purpose string, windowKey int64) string {
	return fmt.Sprintf("email-dispatch-abuse:%v:src:%v", purpose, windowKey)
}

func PrefixEmailDispatchMailboxProbe(purpose string, windowKey int64) string {
	return fmt.Sprintf("email-dispatch-abuse:%v:mailbox:%v", purpose, windowKey)
}

func PrefixInsightsCache(scopeId string, endpoint string) string {
	return fmt.Sprintf("insights-cache:%v:%v", scopeId, endpoint)
}

func PrefixWorkerHeartbeatIndex(workerType string) string {
	return fmt.Sprintf("worker-heartbeat:{%v}", workerType)
}

func PrefixWorkerHeartbeat(workerType string, instanceId string) string {
	return fmt.Sprintf("worker-heartbeat:{%v}:%v", workerType, instanceId)
}

const PrefixUpdateCheckLatestVersion = "update-check-latest-version"

const PrefixUpdateCheckCliReleases = "update-check-cli-releases"

const PrefixInvalidatingCache = "invalidating-cache"

func PrefixAuditLogCollapseWindow(key string) string {
	return fmt.Sprintf("audit-log-collapse-window-%v", key)
}

func PrefixAuditLogCollapseCount(key string, windowStart string) string {
	return fmt.Sprintf("audit-log-collapse-count-%v-%v", key, windowStart)
}

func PrefixPkiCertificateQuotaCount(orgId string) string {
	return fmt.Sprintf("pki-certificate-quota-count-%v", orgId)
}

func PrefixPkiWildcardCertificateQuotaCount(orgId string) string {
	return fmt.Sprintf("pki-wildcard-certificate-quota-count-%v", orgId)
}

func PrefixIdentityLockoutState(identityId string, authMethod string, slug string) string {
	return fmt.Sprintf("lockout:identity:{%v}:%v:%v", identityId, authMethod, slug)
}

func PrefixIdentityLockoutIndex(identityId string) string {
	return fmt.Sprintf("lockout:identity:{%v}", identityId)
}

func PrefixIdentityLockoutMember(authMethod string, slug string) string {
	return fmt.Sprintf("%v:%v", authMethod, slug)
}

func PrefixTelemetryAggregatedEventStream(event string, bucketId string) string {
	return fmt.Sprintf("telemetry-agg-stream:%v:%v", event, bucketId)
}

func PrefixTelemetryAggregatedEventStreamPublishing(event string, bucketId string) string {
	return fmt.Sprintf("telemetry-agg-publishing:%v:%v", event, bucketId)
}

func PrefixTelemetryAggregatedEventStreamPublishAttempts(event string, bucketId string) string {
	return fmt.Sprintf("telemetry-agg-publish-attempts:%v:%v", event, bucketId)
}

func PrefixSecretReadActivityGate(day string, actorId string, scope string) string {
	return fmt.Sprintf("secret-read-activity:%v:%v:%v", day, actorId, scope)
}

const PrefixSecretReadActivityStream = "secret-read-activity-stream"

const PrefixSecretReadActivityConsumerLock = "secret-read-activity:consumer-lock"

func PrefixSecretReadActivityUnusedAccessLock(projectId string) string {
	return fmt.Sprintf("secret-read-activity:unused-access-lock:%v", projectId)
}

func PrefixNativeIntegrationDeprecationNotice(orgId string, period string) string {
	return fmt.Sprintf("native-integration-deprecation-notice:%v:%v", orgId, period)
}

func PrefixLegacyPkiDeprecationNotice(orgId string, period string) string {
	return fmt.Sprintf("legacy-pki-deprecation-notice:%v:%v", orgId, period)
}

func PrefixSamlAssertionReplay(samlConfigId string, assertionIdHash string) string {
	return fmt.Sprintf("saml-assertion-replay:%v:%v", samlConfigId, assertionIdHash)
}

func PrefixAgentVaultManagedMcpLogRows(sessionId string) string {
	return fmt.Sprintf("agent-vault-mcp-log:v1:{av-mcp-log}:rows:%v", sessionId)
}

func PrefixAgentVaultManagedMcpLogMeta(sessionId string) string {
	return fmt.Sprintf("agent-vault-mcp-log:v1:{av-mcp-log}:meta:%v", sessionId)
}

func PrefixAgentVaultManagedMcpLogSessionBytes(sessionId string) string {
	return fmt.Sprintf("agent-vault-mcp-log:v1:{av-mcp-log}:bytes:session:%v", sessionId)
}

func PrefixAgentVaultManagedMcpLogOrgBytes(orgId string) string {
	return fmt.Sprintf("agent-vault-mcp-log:v1:{av-mcp-log}:bytes:org:%v", orgId)
}

const PrefixAgentVaultManagedMcpLogGlobalBytes = "agent-vault-mcp-log:v1:{av-mcp-log}:bytes:global"

const PrefixAgentVaultManagedMcpLogIndex = "agent-vault-mcp-log:v1:{av-mcp-log}:index"

func PrefixAgentVaultManagedMcpLogStorageBackoff(projectId string) string {
	return fmt.Sprintf("agent-vault-mcp-log:storage-backoff:%v", projectId)
}

func PrefixAgentVaultManagedMcpLogStorageProbe(projectId string) string {
	return fmt.Sprintf("agent-vault-mcp-log:storage-probe:%v", projectId)
}

func PrefixAgentVaultManagedMcpUsageCount(minute int64, orgId string) string {
	return fmt.Sprintf("agent-vault-mcp-usage:{%v}:org:%v", minute, orgId)
}

func PrefixAgentVaultManagedMcpUsageOrgs(minute int64) string {
	return fmt.Sprintf("agent-vault-mcp-usage:{%v}:orgs", minute)
}

const PrefixSecretManagerCachePattern = SecretManagerCachePrefix + ":*"

// PrefixAppConnectionConcurrentJobs takes an empty targetHost for a connection that is not host-scoped.
func PrefixAppConnectionConcurrentJobs(connectionId, targetHost string) string {
	return "app-connection-concurrency-" + connectionId + hostSuffix(targetHost)
}

// PrefixAppConnectionCommandLock takes an empty targetHost for a connection that is not host-scoped.
func PrefixAppConnectionCommandLock(connectionId, targetHost string) string {
	return "app-connection-command-mutex-" + connectionId + hostSuffix(targetHost)
}

func hostSuffix(targetHost string) string {
	if targetHost == "" {
		return ""
	}
	return "-" + strings.ToLower(targetHost)
}

type SecretsServiceLayerCacheKey struct {
	ProjectID             string
	Version               int64
	ActorID               string
	PermissionFingerprint string
	PermissionHash        string
	RequestParamsHash     string
}

func PrefixSecretsServiceLayerCache(k SecretsServiceLayerCacheKey) string {
	return fmt.Sprintf("%s:%s:secrets_v2-dal:v%d:get-secrets-service-layer-zstd:%s-%s-%s-%s",
		SecretManagerCachePrefix, k.ProjectID, k.Version, k.ActorID, k.PermissionFingerprint, k.PermissionHash, k.RequestParamsHash)
}

// PrefixSigningActivityTrend takes an empty signerId for the trend across all signers.
func PrefixSigningActivityTrend(projectId, rangeKey, signerId string) string {
	if signerId == "" {
		signerId = "all"
	}
	return fmt.Sprintf("signing-activity-trend:%s:%s:%s", projectId, rangeKey, signerId)
}
