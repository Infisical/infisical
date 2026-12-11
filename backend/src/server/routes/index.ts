import type { ClickHouseClient } from "@clickhouse/client";
import type { FastifyCookieOptions } from "@fastify/cookie";
import cookie from "@fastify/cookie";
import { Knex } from "knex";

import { TDomains } from "@app/domains/domains";
import { secretAccessApprovalPolicyDALFactory } from "@app/ee/services/access-approval-policy/access-approval-policy-dal";
import { secretAccessApprovalPolicyServiceFactory } from "@app/ee/services/access-approval-policy/access-approval-policy-service";
import { secretAccessApprovalRequestDALFactory } from "@app/ee/services/access-approval-request/access-approval-request-dal";
import { secretAccessApprovalRequestServiceFactory } from "@app/ee/services/access-approval-request/access-approval-request-service";
import { agentProxyCaServiceFactory } from "@app/ee/services/agent-proxy-ca/agent-proxy-ca-service";
import { orgAgentProxyConfigDALFactory } from "@app/ee/services/agent-proxy-ca/org-agent-proxy-config-dal";
import { agentVaultAccessBundleDALFactory } from "@app/ee/services/agent-vault-access-bundle/agent-vault-access-bundle-dal";
import { agentVaultAccessBundleServiceFactory } from "@app/ee/services/agent-vault-access-bundle/agent-vault-access-bundle-service";
import { agentVaultServiceCustomHeaderDALFactory } from "@app/ee/services/agent-vault-access-bundle/agent-vault-service-custom-header-dal";
import { agentVaultServiceDALFactory } from "@app/ee/services/agent-vault-access-bundle/agent-vault-service-dal";
import { agentVaultServiceSubstitutionDALFactory } from "@app/ee/services/agent-vault-access-bundle/agent-vault-service-substitution-dal";
import { agentVaultServiceVariableReferenceDALFactory } from "@app/ee/services/agent-vault-access-bundle/agent-vault-service-variable-reference-dal";
import {
  agentVaultDelegationDALFactory,
  agentVaultDelegationSubjectDALFactory
} from "@app/ee/services/agent-vault-delegation/agent-vault-delegation-dal";
import { agentVaultDelegationServiceFactory } from "@app/ee/services/agent-vault-delegation/agent-vault-delegation-service";
import { agentVaultFreeUsageNoticeServiceFactory } from "@app/ee/services/agent-vault-free-usage-notice/agent-vault-free-usage-notice-service";
import { agentVaultHookDALFactory } from "@app/ee/services/agent-vault-hook/agent-vault-hook-dal";
import { agentVaultHookServiceFactory } from "@app/ee/services/agent-vault-hook/agent-vault-hook-service";
import { agentVaultLlmUsageDALFactory } from "@app/ee/services/agent-vault-llm-usage/agent-vault-llm-usage-dal";
import { agentVaultMemberDALFactory } from "@app/ee/services/agent-vault-member/agent-vault-member-dal";
import { agentVaultMembershipServiceFactory } from "@app/ee/services/agent-vault-member/agent-vault-membership-service";
import { agentVaultOauthServiceFactory } from "@app/ee/services/agent-vault-oauth/agent-vault-oauth-service";
import {
  agentVaultPersonalValueDALFactory,
  agentVaultPersonalValueReferenceDALFactory
} from "@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-dal";
import { agentVaultPersonalValueServiceFactory } from "@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-service";
import { agentVaultProjectResolverFactory } from "@app/ee/services/agent-vault-project/agent-vault-project-resolver";
import { agentVaultProxyDALFactory } from "@app/ee/services/agent-vault-proxy/agent-vault-proxy-dal";
import { agentVaultProxyServiceFactory } from "@app/ee/services/agent-vault-proxy/agent-vault-proxy-service";
import { agentVaultResolveDALFactory } from "@app/ee/services/agent-vault-proxy/agent-vault-resolve-dal";
import { agentVaultSessionLogConfigDALFactory } from "@app/ee/services/agent-vault-session-log/agent-vault-session-log-config-dal";
import { AgentVaultSessionLogsNamespace } from "@app/ee/services/agent-vault-session-log/agent-vault-session-log-fns";
import { agentVaultSessionLogServiceFactory } from "@app/ee/services/agent-vault-session-log/agent-vault-session-log-service";
import { agentVaultSessionAccessBundleDALFactory } from "@app/ee/services/agent-vault-session/agent-vault-session-access-bundle-dal";
import { agentVaultSessionDALFactory } from "@app/ee/services/agent-vault-session/agent-vault-session-dal";
import { agentVaultSessionInlineServiceDALFactory } from "@app/ee/services/agent-vault-session/agent-vault-session-inline-service-dal";
import { agentVaultSessionInlineSkillDALFactory } from "@app/ee/services/agent-vault-session/agent-vault-session-inline-skill-dal";
import { agentVaultSessionServiceFactory } from "@app/ee/services/agent-vault-session/agent-vault-session-service";
import { agentVaultSessionServiceDALFactory } from "@app/ee/services/agent-vault-session/agent-vault-session-service-dal";
import { agentVaultSessionSkillDALFactory } from "@app/ee/services/agent-vault-session/agent-vault-session-skill-dal";
import { agentVaultSessionStatsDALFactory } from "@app/ee/services/agent-vault-session/agent-vault-session-stats-dal";
import { agentVaultSkillBundleDALFactory } from "@app/ee/services/agent-vault-skill/agent-vault-skill-bundle-dal";
import { agentVaultSkillDALFactory } from "@app/ee/services/agent-vault-skill/agent-vault-skill-dal";
import { agentVaultSkillServiceFactory } from "@app/ee/services/agent-vault-skill/agent-vault-skill-service";
import { agentVaultSkillVersionDALFactory } from "@app/ee/services/agent-vault-skill/agent-vault-skill-version-dal";
import { agentVaultVariableDALFactory } from "@app/ee/services/agent-vault-variable/agent-vault-variable-dal";
import { agentVaultVariableServiceFactory } from "@app/ee/services/agent-vault-variable/agent-vault-variable-service";
import { assumePrivilegeServiceFactory } from "@app/ee/services/assume-privilege/assume-privilege-service";
import { auditLogStreamOutboxDALFactory } from "@app/ee/services/audit-log-stream-outbox/audit-log-stream-outbox-dal";
import { auditLogStreamOutboxQueueFactory } from "@app/ee/services/audit-log-stream-outbox/audit-log-stream-outbox-queue";
import { auditLogStreamOutboxServiceFactory } from "@app/ee/services/audit-log-stream-outbox/audit-log-stream-outbox-service";
import { auditLogStreamDALFactory } from "@app/ee/services/audit-log-stream/audit-log-stream-dal";
import { auditLogStreamServiceFactory } from "@app/ee/services/audit-log-stream/audit-log-stream-service";
import { auditLogAiFilterServiceFactory } from "@app/ee/services/audit-log/audit-log-ai-filter-service";
import { clickhouseAuditLogDALFactory } from "@app/ee/services/audit-log/audit-log-clickhouse-dal";
import { auditLogDALFactory } from "@app/ee/services/audit-log/audit-log-dal";
import { auditLogQueueServiceFactory } from "@app/ee/services/audit-log/audit-log-queue";
import { auditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-service";
import { auditLogSettingsDALFactory } from "@app/ee/services/audit-log/audit-log-settings-dal";
import { auditLogSettingsServiceFactory } from "@app/ee/services/audit-log/audit-log-settings-service";
import { auditReportDALFactory } from "@app/ee/services/audit-report/audit-report-dal";
import { auditReportQueueServiceFactory } from "@app/ee/services/audit-report/audit-report-queue";
import { auditReportServiceFactory } from "@app/ee/services/audit-report/audit-report-service";
import { certificateAuthorityCrlDALFactory } from "@app/ee/services/certificate-authority-crl/certificate-authority-crl-dal";
import { certificateAuthorityCrlServiceFactory } from "@app/ee/services/certificate-authority-crl/certificate-authority-crl-service";
import { certificateAuthorityCrossSignedCertDALFactory } from "@app/ee/services/certificate-authority-cross-signed-cert/certificate-authority-cross-signed-cert-dal";
import { certificateAuthorityCrossSignedCertServiceFactory } from "@app/ee/services/certificate-authority-cross-signed-cert/certificate-authority-cross-signed-cert-service";
import { certificateAuthorityOcspServiceFactory } from "@app/ee/services/certificate-authority-ocsp/certificate-authority-ocsp-service";
import { certificateEstServiceFactory } from "@app/ee/services/certificate-est/certificate-est-service";
import { dynamicSecretLeaseDALFactory } from "@app/ee/services/dynamic-secret-lease/dynamic-secret-lease-dal";
import { dynamicSecretLeaseQueueServiceFactory } from "@app/ee/services/dynamic-secret-lease/dynamic-secret-lease-queue";
import { dynamicSecretLeaseServiceFactory } from "@app/ee/services/dynamic-secret-lease/dynamic-secret-lease-service";
import { dynamicSecretDALFactory } from "@app/ee/services/dynamic-secret/dynamic-secret-dal";
import { dynamicSecretServiceFactory } from "@app/ee/services/dynamic-secret/dynamic-secret-service";
import { buildDynamicSecretProviders } from "@app/ee/services/dynamic-secret/providers";
import { emailDomainDALFactory } from "@app/ee/services/email-domain/email-domain-dal";
import { eventBusServiceFactory } from "@app/ee/services/event-bus/event-bus-service";
import { externalKmsServiceFactory } from "@app/ee/services/external-kms/external-kms-service";
import { gatewayPoolDalFactory } from "@app/ee/services/gateway-pool/gateway-pool-dal";
import { gatewayPoolMembershipDalFactory } from "@app/ee/services/gateway-pool/gateway-pool-membership-dal";
import { gatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { gatewayV2DalFactory } from "@app/ee/services/gateway-v2/gateway-v2-dal";
import { gatewayV2ServiceFactory, TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { orgGatewayConfigV2DalFactory } from "@app/ee/services/gateway-v2/org-gateway-config-v2-dal";
import { githubOrgSyncDALFactory } from "@app/ee/services/github-org-sync/github-org-sync-dal";
import { githubOrgSyncServiceFactory } from "@app/ee/services/github-org-sync/github-org-sync-service";
import { groupDALFactory } from "@app/ee/services/group/group-dal";
import { groupServiceFactory } from "@app/ee/services/group/group-service";
import { identityGroupMembershipDALFactory } from "@app/ee/services/group/identity-group-membership-dal";
import { userGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { honeyTokenConfigDALFactory } from "@app/ee/services/honey-token-config/honey-token-config-dal";
import { honeyTokenConfigServiceFactory } from "@app/ee/services/honey-token-config/honey-token-config-service";
import { honeyTokenCleanupQueueFactory } from "@app/ee/services/honey-token/honey-token-cleanup-queue";
import { honeyTokenCleanupServiceFactory } from "@app/ee/services/honey-token/honey-token-cleanup-service";
import { honeyTokenDALFactory } from "@app/ee/services/honey-token/honey-token-dal";
import { honeyTokenEventDALFactory } from "@app/ee/services/honey-token/honey-token-event-dal";
import { honeyTokenServiceFactory } from "@app/ee/services/honey-token/honey-token-service";
import { identityAuthTemplateDALFactory } from "@app/ee/services/identity-auth-template/identity-auth-template-dal";
import { identityAuthTemplateServiceFactory } from "@app/ee/services/identity-auth-template/identity-auth-template-service";
import { insightsDALFactory } from "@app/ee/services/insights/insights-dal";
import { insightsServiceFactory } from "@app/ee/services/insights/insights-service";
import { kmipServerDALFactory } from "@app/ee/services/kmip-server/kmip-server-dal";
import { kmipServerServiceFactory } from "@app/ee/services/kmip-server/kmip-server-service";
import { kmipClientCertificateDALFactory } from "@app/ee/services/kmip/kmip-client-certificate-dal";
import { kmipClientDALFactory } from "@app/ee/services/kmip/kmip-client-dal";
import { kmipOperationServiceFactory } from "@app/ee/services/kmip/kmip-operation-service";
import { kmipOrgConfigDALFactory } from "@app/ee/services/kmip/kmip-org-config-dal";
import { kmipOrgServerCertificateDALFactory } from "@app/ee/services/kmip/kmip-org-server-certificate-dal";
import { kmipServiceFactory } from "@app/ee/services/kmip/kmip-service";
import { ldapConfigDALFactory } from "@app/ee/services/ldap-config/ldap-config-dal";
import { ldapConfigServiceFactory } from "@app/ee/services/ldap-config/ldap-config-service";
import { ldapGroupMapDALFactory } from "@app/ee/services/ldap-config/ldap-group-map-dal";
import { channelBindingCacheFactory } from "@app/ee/services/microsoft-autoenrollment/microsoft-autoenrollment-channel-binding-cache";
import { checkMicrosoftAutoenrollmentRequestBeforeSigning } from "@app/ee/services/microsoft-autoenrollment/microsoft-autoenrollment-eligibility-fns";
import { microsoftAutoenrollmentRequestDALFactory } from "@app/ee/services/microsoft-autoenrollment/microsoft-autoenrollment-request-dal";
import { microsoftAutoenrollmentServiceFactory } from "@app/ee/services/microsoft-autoenrollment/microsoft-autoenrollment-service";
import { oidcConfigDALFactory } from "@app/ee/services/oidc/oidc-config-dal";
import { oidcConfigServiceFactory } from "@app/ee/services/oidc/oidc-config-service";
import { pamAccessApprovalResourceFactory } from "@app/ee/services/pam-access-request/pam-access-approval-resource";
import { pamAccessRequestServiceFactory } from "@app/ee/services/pam-access-request/pam-access-request-service";
import { pamFolderNotificationConfigDALFactory } from "@app/ee/services/pam-access-request/pam-folder-notification-config-dal";
import { pamAccountHeartbeatQueueServiceFactory } from "@app/ee/services/pam-account-heartbeat/pam-account-heartbeat-queue";
import { pamAccountHeartbeatServiceFactory } from "@app/ee/services/pam-account-heartbeat/pam-account-heartbeat-service";
import { pamAccountRotationQueueServiceFactory } from "@app/ee/services/pam-account-rotation/pam-account-rotation-queue";
import { pamAccountRotationServiceFactory } from "@app/ee/services/pam-account-rotation/pam-account-rotation-service";
import { pamAccountTemplateDALFactory } from "@app/ee/services/pam-account-template/pam-account-template-dal";
import { pamAccountTemplateServiceFactory } from "@app/ee/services/pam-account-template/pam-account-template-service";
import { pamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import { pamAccountServiceFactory } from "@app/ee/services/pam-account/pam-account-service";
import { pamDevicePostureServiceFactory } from "@app/ee/services/pam-device-posture/pam-device-posture-service";
import { pamDeviceVerificationDALFactory } from "@app/ee/services/pam-device-posture/pam-device-verification-dal";
import { pamAccountDependencyDALFactory } from "@app/ee/services/pam-discovery/pam-account-dependency-dal";
import { pamDiscoveredAccountDALFactory } from "@app/ee/services/pam-discovery/pam-discovered-account-dal";
import { pamDiscoverySourceDALFactory } from "@app/ee/services/pam-discovery/pam-discovery-source-dal";
import { pamDiscoverySourceRunDALFactory } from "@app/ee/services/pam-discovery/pam-discovery-source-run-dal";
import { pamDiscoverySourceServiceFactory } from "@app/ee/services/pam-discovery/pam-discovery-source-service";
import { pamFolderDALFactory } from "@app/ee/services/pam-folder/pam-folder-dal";
import { pamFolderServiceFactory } from "@app/ee/services/pam-folder/pam-folder-service";
import { pamMembershipServiceFactory } from "@app/ee/services/pam-membership/pam-membership-service";
import { pamProjectResolverFactory } from "@app/ee/services/pam-project/pam-project-resolver";
import { pamSessionActivityServiceFactory } from "@app/ee/services/pam-session-activity/pam-session-activity-service";
import { pamSessionEventChunkDALFactory } from "@app/ee/services/pam-session-recording/pam-recording-chunk-dal";
import { pamSessionChunkServiceFactory } from "@app/ee/services/pam-session-recording/pam-recording-chunk-service";
import { pamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { pamSessionExpirationServiceFactory } from "@app/ee/services/pam-session/pam-session-expiration-queue";
import { pamSessionServiceFactory } from "@app/ee/services/pam-session/pam-session-service";
import { pamWebAccessServiceFactory } from "@app/ee/services/pam-web-access/pam-web-access-service";
import { pamAuditLogScopeResolverFactory } from "@app/ee/services/pam/pam-audit-log-fns";
import { pitServiceFactory } from "@app/ee/services/pit/pit-service";
import { pkiAcmeAccountDALFactory } from "@app/ee/services/pki-acme/pki-acme-account-dal";
import { pkiAcmeAuthDALFactory } from "@app/ee/services/pki-acme/pki-acme-auth-dal";
import { pkiAcmeChallengeDALFactory } from "@app/ee/services/pki-acme/pki-acme-challenge-dal";
import { pkiAcmeChallengeServiceFactory } from "@app/ee/services/pki-acme/pki-acme-challenge-service";
import { pkiAcmeOrderAuthDALFactory } from "@app/ee/services/pki-acme/pki-acme-order-auth-dal";
import { pkiAcmeOrderDALFactory } from "@app/ee/services/pki-acme/pki-acme-order-dal";
import { pkiAcmeQueueServiceFactory } from "@app/ee/services/pki-acme/pki-acme-queue";
import { pkiAcmeServiceFactory } from "@app/ee/services/pki-acme/pki-acme-service";
import { pkiCertificateInstallationCertDALFactory } from "@app/ee/services/pki-discovery/pki-certificate-installation-cert-dal";
import { pkiCertificateInstallationDALFactory } from "@app/ee/services/pki-discovery/pki-certificate-installation-dal";
import { pkiDiscoveryConfigDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-config-dal";
import { pkiDiscoveryInstallationDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-installation-dal";
import { pkiDiscoveryQueueFactory } from "@app/ee/services/pki-discovery/pki-discovery-queue";
import { pkiDiscoveryScanHistoryDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-scan-history-dal";
import { pkiDiscoveryServiceFactory } from "@app/ee/services/pki-discovery/pki-discovery-service";
import { pkiInstallationServiceFactory } from "@app/ee/services/pki-discovery/pki-installation-service";
import { scepDynamicChallengeDALFactory } from "@app/ee/services/pki-scep/pki-scep-dynamic-challenge-dal";
import { scepIntuneRevocationSyncQueueFactory } from "@app/ee/services/pki-scep/pki-scep-intune-revocation-sync-queue";
import { pkiScepServiceFactory } from "@app/ee/services/pki-scep/pki-scep-service";
import { scepTransactionDALFactory } from "@app/ee/services/pki-scep/pki-scep-transaction-dal";
import { projectEventsServiceFactory } from "@app/ee/services/project-events/project-events-service";
import { projectEventsSSEServiceFactory } from "@app/ee/services/project-events/project-events-sse-service";
import { proxiedServiceCredentialDALFactory } from "@app/ee/services/proxied-service/proxied-service-credential-dal";
import { proxiedServiceDALFactory } from "@app/ee/services/proxied-service/proxied-service-dal";
import { proxiedServiceServiceFactory } from "@app/ee/services/proxied-service/proxied-service-service";
import { instanceRelayConfigDalFactory } from "@app/ee/services/relay/instance-relay-config-dal";
import { orgRelayConfigDalFactory } from "@app/ee/services/relay/org-relay-config-dal";
import { relayDalFactory } from "@app/ee/services/relay/relay-dal";
import { relayServiceFactory } from "@app/ee/services/relay/relay-service";
import { resourceAwsAuthDALFactory } from "@app/ee/services/resource-auth-method/aws-auth-dal";
import { gatewayProxyRegistryFactory } from "@app/ee/services/resource-auth-method/gateway-proxy-registry";
import { resourceGcpAuthDALFactory } from "@app/ee/services/resource-auth-method/gcp-auth-dal";
import { resourceKubernetesAuthDALFactory } from "@app/ee/services/resource-auth-method/kubernetes-auth-dal";
import { resourceAuthMethodDALFactory } from "@app/ee/services/resource-auth-method/resource-auth-method-dal";
import { resourceAuthMethodServiceFactory } from "@app/ee/services/resource-auth-method/resource-auth-method-service";
import { resourceTokenAuthDALFactory } from "@app/ee/services/resource-auth-method/token-auth-dal";
import { samlConfigDALFactory } from "@app/ee/services/saml-config/saml-config-dal";
import { samlConfigServiceFactory } from "@app/ee/services/saml-config/saml-config-service";
import { scimDALFactory } from "@app/ee/services/scim/scim-dal";
import { scimEventsDALFactory } from "@app/ee/services/scim/scim-events-dal";
import { scimServiceFactory } from "@app/ee/services/scim/scim-service";
import { secretChangePolicyDALFactory } from "@app/ee/services/secret-change-policy/secret-change-policy-dal";
import { secretChangePolicyServiceFactory } from "@app/ee/services/secret-change-policy/secret-change-policy-service";
import { secretChangeRequestDALFactory } from "@app/ee/services/secret-change-request/secret-change-request-dal";
import { secretChangeRequestServiceFactory } from "@app/ee/services/secret-change-request/secret-change-request-service";
import { secretReadActivityDALFactory } from "@app/ee/services/secret-read-activity/secret-read-activity-dal";
import { secretReadActivityQueueServiceFactory } from "@app/ee/services/secret-read-activity/secret-read-activity-queue";
import { secretReadActivityServiceFactory } from "@app/ee/services/secret-read-activity/secret-read-activity-service";
import { secretReplicationServiceFactory } from "@app/ee/services/secret-replication/secret-replication-service";
import { secretRotationV2DALFactory } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-dal";
import { secretRotationV2QueueServiceFactory } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-queue";
import { secretRotationV2ServiceFactory } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-service";
import { secretScanningV2DALFactory } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-dal";
import { secretScanningV2InstanceServiceFactory } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-instance-service";
import { secretScanningV2ProjectResolverFactory } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-project-resolver";
import { secretScanningV2QueueServiceFactory } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-queue";
import { secretScanningV2ServiceFactory } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-service";
import { gitAppDALFactory } from "@app/ee/services/secret-scanning/git-app-dal";
import { gitAppInstallSessionDALFactory } from "@app/ee/services/secret-scanning/git-app-install-session-dal";
import { secretScanningDALFactory } from "@app/ee/services/secret-scanning/secret-scanning-dal";
import { secretScanningQueueFactory } from "@app/ee/services/secret-scanning/secret-scanning-queue";
import { secretScanningServiceFactory } from "@app/ee/services/secret-scanning/secret-scanning-service";
import { subOrgServiceFactory } from "@app/ee/services/sub-org/sub-org-service";
import { trustedIpDALFactory } from "@app/ee/services/trusted-ip/trusted-ip-dal";
import { trustedIpServiceFactory } from "@app/ee/services/trusted-ip/trusted-ip-service";
import { keyValueStoreDALFactory } from "@app/keystore/key-value-store-dal";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { formatSmtpOAuthConfig, getConfig, TEnvConfig } from "@app/lib/config/env";
import { TCronJobFactory } from "@app/lib/cron/cron-job";
import { TLocalRefreshHandle } from "@app/lib/cron/local-refresh";
import { initGatewayLoadTracker } from "@app/lib/gateway-v2/gateway-load-tracker";
import { legacyEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { RunMode } from "@app/lib/types";
import { workerHeartbeatFactory } from "@app/lib/worker-heartbeat/worker-heartbeat";
import { TQueueServiceFactory } from "@app/queue";
import { registerSecretScanningV2Webhooks } from "@app/server/plugins/secret-scanner-v2";
import { registerApiRoutes } from "@app/server/routes/api-routes";
import { accessTokenQueueServiceFactory } from "@app/services/access-token-queue/access-token-queue";
import { accountRecoveryServiceFactory } from "@app/services/account-recovery/account-recovery-service";
import { additionalPrivilegeDALFactory } from "@app/services/additional-privilege/additional-privilege-dal";
import { aiServiceFactory } from "@app/services/ai/ai-service";
import { alertChannelDALFactory } from "@app/services/alert/alert-channel-dal";
import { alertChannelMembershipDALFactory } from "@app/services/alert/alert-channel-membership-dal";
import { alertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { alertChannelServiceFactory } from "@app/services/alert/alert-channel-service";
import { alertChannelTestServiceFactory } from "@app/services/alert/alert-channel-test-service";
import { alertDALFactory } from "@app/services/alert/alert-dal";
import { alertEngineFactory } from "@app/services/alert/alert-engine";
import { alertEventConsumerFactory } from "@app/services/alert/alert-event-consumer";
import { alertHistoryDALFactory } from "@app/services/alert/alert-history-dal";
import { alertMessageResolutionConsumerFactory } from "@app/services/alert/alert-message-resolution-consumer";
import { alertMessageResolutionFactory } from "@app/services/alert/alert-message-resolution-fns";
import { alertProviderRegistryFactory } from "@app/services/alert/alert-provider-registry";
import { alertQueueServiceFactory } from "@app/services/alert/alert-queue";
import { alertRecipientResolverFactory } from "@app/services/alert/alert-recipient-resolver";
import { alertServiceFactory } from "@app/services/alert/alert-service";
import { alertSlackMessageDALFactory } from "@app/services/alert/alert-slack-message-dal";
import { auditLogStreamAlertDALFactory } from "@app/services/alert/providers/audit-log-stream-alert-dal";
import { auditLogStreamAlertProviderFactory } from "@app/services/alert/providers/audit-log-stream-alert-provider";
import { certManagerAlertProviderFactory } from "@app/services/alert/providers/cert-manager-alert-provider";
import { certManagerApplicationAlertProviderFactory } from "@app/services/alert/providers/cert-manager-application-alert-provider";
import { certManagerCaAlertDALFactory } from "@app/services/alert/providers/cert-manager-ca-alert-dal";
import { certManagerCaAlertProviderFactory } from "@app/services/alert/providers/cert-manager-ca-alert-provider";
import { certManagerCertificateAlertDALFactory } from "@app/services/alert/providers/cert-manager-certificate-alert-dal";
import { certManagerSignerAlertDALFactory } from "@app/services/alert/providers/cert-manager-signer-alert-dal";
import { certManagerSignerAlertProviderFactory } from "@app/services/alert/providers/cert-manager-signer-alert-provider";
import { gatewayAlertDALFactory } from "@app/services/alert/providers/gateway-alert-dal";
import { gatewayAlertProviderFactory } from "@app/services/alert/providers/gateway-alert-provider";
import { honeyTokenAlertDALFactory } from "@app/services/alert/providers/honey-token-alert-dal";
import { honeyTokenAlertProviderFactory } from "@app/services/alert/providers/honey-token-alert-provider";
import { identityCredentialAlertDALFactory } from "@app/services/alert/providers/identity-credential-alert-dal";
import { identityCredentialAlertProviderFactory } from "@app/services/alert/providers/identity-credential-alert-provider";
import { pamFolderAlertDALFactory } from "@app/services/alert/providers/pam-folder-alert-dal";
import { pamFolderAlertProviderFactory } from "@app/services/alert/providers/pam-folder-alert-provider";
import { secretReminderAlertDALFactory } from "@app/services/alert/providers/secret-reminder-alert-dal";
import { secretReminderAlertProviderFactory } from "@app/services/alert/providers/secret-reminder-alert-provider";
import { secretRotationAlertDALFactory } from "@app/services/alert/providers/secret-rotation-alert-dal";
import { secretRotationAlertProviderFactory } from "@app/services/alert/providers/secret-rotation-alert-provider";
import { secretScanningAlertDALFactory } from "@app/services/alert/providers/secret-scanning-alert-dal";
import { secretScanningAlertProviderFactory } from "@app/services/alert/providers/secret-scanning-alert-provider";
import { secretSyncAlertDALFactory } from "@app/services/alert/providers/secret-sync-alert-dal";
import { secretSyncAlertProviderFactory } from "@app/services/alert/providers/secret-sync-alert-provider";
import { announcementServiceFactory } from "@app/services/announcement/announcement-service";
import { appConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { appConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import {
  appConnectionCredentialRotationDALFactory,
  appConnectionCredentialRotationQueueFactory,
  appConnectionCredentialRotationServiceFactory
} from "@app/services/app-connection/credential-rotation";
import {
  approvalPolicyBypassersDALFactory,
  approvalPolicyDALFactory,
  approvalPolicySecretEnvironmentDALFactory,
  approvalPolicyStepApproversDALFactory,
  approvalPolicyStepsDALFactory
} from "@app/services/approval-policy/approval-policy-dal";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";
import { approvalPolicyServiceFactory } from "@app/services/approval-policy/approval-policy-service";
import { TApprovalResourceRegistry } from "@app/services/approval-policy/approval-policy-types";
import {
  approvalRequestApprovalsDALFactory,
  approvalRequestDALFactory,
  approvalRequestGrantsDALFactory,
  approvalRequestStepEligibleApproversDALFactory,
  approvalRequestStepsDALFactory
} from "@app/services/approval-policy/approval-request-dal";
import { approvalPolicyAutoApprovalDALFactory } from "@app/services/approval-policy/auto-approval/auto-approval-dal";
import { autoApprovalServiceFactory } from "@app/services/approval-policy/auto-approval/auto-approval-service";
import { certDeletionApprovalResourceFactory } from "@app/services/approval-policy/cert-deletion/cert-deletion-policy-factory";
import { certRequestApprovalResourceFactory } from "@app/services/approval-policy/cert-request/cert-request-policy-factory";
import { certRevocationApprovalResourceFactory } from "@app/services/approval-policy/cert-revocation/cert-revocation-policy-factory";
import { codeSigningApprovalResourceFactory } from "@app/services/approval-policy/code-signing/code-signing-policy-factory";
import { secretAccessApprovalGlobalResourceFactory } from "@app/services/approval-policy/secret-access/secret-access-policy-factory";
import { approvalRequestSlackMessageDALFactory } from "@app/services/approval-policy/slack-direct-message/approval-request-slack-message-dal";
import { approvalSlackDmResolutionConsumerFactory } from "@app/services/approval-policy/slack-direct-message/approval-slack-dm-resolution-consumer";
import { approvalSlackInteractionServiceFactory } from "@app/services/approval-policy/slack-direct-message/approval-slack-interaction-service";
import { tokenDALFactory } from "@app/services/auth-token/auth-token-dal";
import { tokenServiceFactory } from "@app/services/auth-token/auth-token-service";
import { authDALFactory } from "@app/services/auth/auth-dal";
import { authLoginServiceFactory } from "@app/services/auth/auth-login-service";
import { authPaswordServiceFactory } from "@app/services/auth/auth-password-service";
import { signupOnboardingResponseDALFactory } from "@app/services/auth/auth-signup-onboarding-dal";
import { authSignupServiceFactory } from "@app/services/auth/auth-signup-service";
import { emailDispatchGuardFactory } from "@app/services/auth/email-dispatch-guard";
import { mfaLockoutServiceFactory } from "@app/services/auth/mfa-lockout-service";
import { certManagerExportServiceFactory } from "@app/services/cert-manager-export/cert-manager-export-service";
import { certManagerInstanceServiceFactory } from "@app/services/cert-manager-instance/cert-manager-instance-service";
import { certManagerProjectResolverFactory } from "@app/services/cert-manager-instance/cert-manager-project-resolver";
import { caAutoRenewalQueueFactory } from "@app/services/certificate-authority/ca-auto-renewal-queue";
import { caKeySourceServiceFactory } from "@app/services/certificate-authority/ca-key-source/ca-key-source-service";
import { caSigningConfigDALFactory } from "@app/services/certificate-authority/ca-signing-config/ca-signing-config-dal";
import { caSigningConfigServiceFactory } from "@app/services/certificate-authority/ca-signing-config/ca-signing-config-service";
import { certificateAuthorityCertDALFactory } from "@app/services/certificate-authority/certificate-authority-cert-dal";
import { certificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { certificateAuthorityQueueFactory } from "@app/services/certificate-authority/certificate-authority-queue";
import { certificateAuthoritySecretDALFactory } from "@app/services/certificate-authority/certificate-authority-secret-dal";
import { certificateAuthorityServiceFactory } from "@app/services/certificate-authority/certificate-authority-service";
import { certificateIssuanceQueueFactory } from "@app/services/certificate-authority/certificate-issuance-queue";
import { DigiCertCertificateAuthorityFns } from "@app/services/certificate-authority/digicert/digicert-certificate-authority-fns";
import { digicertCertificateAuthorityQueueServiceFactory } from "@app/services/certificate-authority/digicert/digicert-certificate-authority-queue";
import { digicertRevocationSyncQueueFactory } from "@app/services/certificate-authority/digicert/digicert-revocation-sync-queue";
import { externalCertificateAuthorityDALFactory } from "@app/services/certificate-authority/external-certificate-authority-dal";
import { GoDaddyCertificateAuthorityFns } from "@app/services/certificate-authority/godaddy/godaddy-certificate-authority-fns";
import { godaddyCertificateAuthorityQueueServiceFactory } from "@app/services/certificate-authority/godaddy/godaddy-certificate-authority-queue";
import { internalCertificateAuthorityDALFactory } from "@app/services/certificate-authority/internal/internal-certificate-authority-dal";
import { InternalCertificateAuthorityFns } from "@app/services/certificate-authority/internal/internal-certificate-authority-fns";
import { internalCertificateAuthorityServiceFactory } from "@app/services/certificate-authority/internal/internal-certificate-authority-service";
import { ZeroSslCertificateAuthorityFns } from "@app/services/certificate-authority/zerossl/zerossl-certificate-authority-fns";
import { zeroSslCertificateAuthorityQueueServiceFactory } from "@app/services/certificate-authority/zerossl/zerossl-certificate-authority-queue";
import { certificateCleanupConfigDALFactory } from "@app/services/certificate-cleanup/certificate-cleanup-dal";
import { certificateCleanupQueueFactory } from "@app/services/certificate-cleanup/certificate-cleanup-queue";
import { certificateCleanupServiceFactory } from "@app/services/certificate-cleanup/certificate-cleanup-service";
import { certificateEstV3ServiceFactory } from "@app/services/certificate-est-v3/certificate-est-v3-service";
import { certificateInventoryViewDALFactory } from "@app/services/certificate-inventory-view/certificate-inventory-view-dal";
import { certificateInventoryViewServiceFactory } from "@app/services/certificate-inventory-view/certificate-inventory-view-service";
import { certificatePolicyDALFactory } from "@app/services/certificate-policy/certificate-policy-dal";
import { certificatePolicyServiceFactory } from "@app/services/certificate-policy/certificate-policy-service";
import { certificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { certificateProfileServiceFactory } from "@app/services/certificate-profile/certificate-profile-service";
import { EnrollmentType } from "@app/services/certificate-profile/certificate-profile-types";
import { certificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import { certificateRequestServiceFactory } from "@app/services/certificate-request/certificate-request-service";
import { certificateSyncDALFactory } from "@app/services/certificate-sync/certificate-sync-dal";
import { certificateTemplateDALFactory } from "@app/services/certificate-template/certificate-template-dal";
import { certificateTemplateEstConfigDALFactory } from "@app/services/certificate-template/certificate-template-est-config-dal";
import { certificateTemplateServiceFactory } from "@app/services/certificate-template/certificate-template-service";
import { certificateApprovalServiceFactory } from "@app/services/certificate-v3/certificate-approval-fns";
import { certificateV3QueueServiceFactory } from "@app/services/certificate-v3/certificate-v3-queue";
import { certificateV3ServiceFactory } from "@app/services/certificate-v3/certificate-v3-service";
import { certificateAlertEventEmitterFactory } from "@app/services/certificate/certificate-alert-events";
import { certificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { certificateDALFactory } from "@app/services/certificate/certificate-dal";
import { certificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";
import { certificateServiceFactory } from "@app/services/certificate/certificate-service";
import { cmekServiceFactory } from "@app/services/cmek/cmek-service";
import { convertorServiceFactory } from "@app/services/convertor/convertor-service";
import { delegatedApprovalCallbackServiceFactory } from "@app/services/delegated-approval-callback/delegated-approval-callback-service";
import { delegatedApprovalDecisionConsumerFactory } from "@app/services/delegated-approval-decision/delegated-approval-decision-consumer";
import { delegatedApprovalDecisionMapsFactory } from "@app/services/delegated-approval-decision/delegated-approval-decision-maps";
import { delegatedApprovalDecisionServiceFactory } from "@app/services/delegated-approval-decision/delegated-approval-decision-service";
import { delegatedApprovalPolicyDALFactory } from "@app/services/delegated-approval/delegated-approval-policy-dal";
import { delegatedApprovalRequestDALFactory } from "@app/services/delegated-approval/delegated-approval-request-dal";
import { delegatedApprovalServiceFactory } from "@app/services/delegated-approval/delegated-approval-service";
import { delegatedApprovalDispatchConsumerFactory } from "@app/services/delegated-approval/dispatch/delegated-approval-dispatch-consumer";
import { acmeEnrollmentConfigDALFactory } from "@app/services/enrollment-config/acme-enrollment-config-dal";
import { apiEnrollmentConfigDALFactory } from "@app/services/enrollment-config/api-enrollment-config-dal";
import { estEnrollmentConfigDALFactory } from "@app/services/enrollment-config/est-enrollment-config-dal";
import { microsoftAutoenrollmentEnrollmentConfigDALFactory } from "@app/services/enrollment-config/microsoft-autoenrollment-enrollment-config-dal";
import { scepEnrollmentConfigDALFactory } from "@app/services/enrollment-config/scep-enrollment-config-dal";
import { externalGroupOrgRoleMappingDALFactory } from "@app/services/external-group-org-role-mapping/external-group-org-role-mapping-dal";
import { externalGroupOrgRoleMappingServiceFactory } from "@app/services/external-group-org-role-mapping/external-group-org-role-mapping-service";
import { externalMigrationQueueFactory } from "@app/services/external-migration/external-migration-queue";
import { externalMigrationServiceFactory } from "@app/services/external-migration/external-migration-service";
import { folderCheckpointResourcesDALFactory } from "@app/services/folder-checkpoint-resources/folder-checkpoint-resources-dal";
import { folderCheckpointDALFactory } from "@app/services/folder-checkpoint/folder-checkpoint-dal";
import { folderCommitChangesDALFactory } from "@app/services/folder-commit-changes/folder-commit-changes-dal";
import { folderCommitDALFactory } from "@app/services/folder-commit/folder-commit-dal";
import { folderCommitQueueServiceFactory } from "@app/services/folder-commit/folder-commit-queue";
import { folderCommitServiceFactory } from "@app/services/folder-commit/folder-commit-service";
import { folderPermissionDALFactory } from "@app/services/folder-permission/folder-permission-dal";
import { folderPermissionServiceFactory } from "@app/services/folder-permission/folder-permission-service";
import { folderTreeCheckpointResourcesDALFactory } from "@app/services/folder-tree-checkpoint-resources/folder-tree-checkpoint-resources-dal";
import { folderTreeCheckpointDALFactory } from "@app/services/folder-tree-checkpoint/folder-tree-checkpoint-dal";
import { gitHubAppDALFactory } from "@app/services/github-app/github-app-dal";
import { gitHubAppServiceFactory } from "@app/services/github-app/github-app-service";
import { groupProjectDALFactory } from "@app/services/group-project/group-project-dal";
import { groupProjectServiceFactory } from "@app/services/group-project/group-project-service";
import { healthAlertServiceFactory } from "@app/services/health-alert/health-alert-queue";
import { hsmConnectorDALFactory } from "@app/services/hsm-connector/hsm-connector-dal";
import { hsmConnectorServiceFactory } from "@app/services/hsm-connector/hsm-connector-service";
import { identityAccessTokenDALFactory } from "@app/services/identity-access-token/identity-access-token-dal";
import { identityAccessTokenRevocationDALFactory } from "@app/services/identity-access-token/identity-access-token-revocation-dal";
import { identityAccessTokenServiceFactory } from "@app/services/identity-access-token/identity-access-token-service";
import { identityAliCloudAuthDALFactory } from "@app/services/identity-alicloud-auth/identity-alicloud-auth-dal";
import { identityAliCloudAuthServiceFactory } from "@app/services/identity-alicloud-auth/identity-alicloud-auth-service";
import { identityAwsAuthDALFactory } from "@app/services/identity-aws-auth/identity-aws-auth-dal";
import { identityAwsAuthServiceFactory } from "@app/services/identity-aws-auth/identity-aws-auth-service";
import { identityAzureAuthDALFactory } from "@app/services/identity-azure-auth/identity-azure-auth-dal";
import { identityAzureAuthServiceFactory } from "@app/services/identity-azure-auth/identity-azure-auth-service";
import { identityGcpAuthDALFactory } from "@app/services/identity-gcp-auth/identity-gcp-auth-dal";
import { identityGcpAuthServiceFactory } from "@app/services/identity-gcp-auth/identity-gcp-auth-service";
import { identityJwtAuthDALFactory } from "@app/services/identity-jwt-auth/identity-jwt-auth-dal";
import { identityJwtAuthServiceFactory } from "@app/services/identity-jwt-auth/identity-jwt-auth-service";
import { identityKubernetesAuthDALFactory } from "@app/services/identity-kubernetes-auth/identity-kubernetes-auth-dal";
import { identityKubernetesAuthServiceFactory } from "@app/services/identity-kubernetes-auth/identity-kubernetes-auth-service";
import { identityLdapAuthDALFactory } from "@app/services/identity-ldap-auth/identity-ldap-auth-dal";
import { identityLdapAuthServiceFactory } from "@app/services/identity-ldap-auth/identity-ldap-auth-service";
import { identityOciAuthDALFactory } from "@app/services/identity-oci-auth/identity-oci-auth-dal";
import { identityOciAuthServiceFactory } from "@app/services/identity-oci-auth/identity-oci-auth-service";
import { identityOidcAuthDALFactory } from "@app/services/identity-oidc-auth/identity-oidc-auth-dal";
import { identityOidcAuthServiceFactory } from "@app/services/identity-oidc-auth/identity-oidc-auth-service";
import { identityProjectDALFactory } from "@app/services/identity-project/identity-project-dal";
import { identityProjectServiceFactory } from "@app/services/identity-project/identity-project-service";
import { identitySpiffeAuthDALFactory } from "@app/services/identity-spiffe-auth/identity-spiffe-auth-dal";
import { identitySpiffeAuthServiceFactory } from "@app/services/identity-spiffe-auth/identity-spiffe-auth-service";
import { identityTlsCertAuthDALFactory } from "@app/services/identity-tls-cert-auth/identity-tls-cert-auth-dal";
import { identityTlsCertAuthServiceFactory } from "@app/services/identity-tls-cert-auth/identity-tls-cert-auth-service";
import { identityTokenAuthDALFactory } from "@app/services/identity-token-auth/identity-token-auth-dal";
import { identityTokenAuthServiceFactory } from "@app/services/identity-token-auth/identity-token-auth-service";
import { identityUaClientSecretDALFactory } from "@app/services/identity-ua/identity-ua-client-secret-dal";
import { identityUaDALFactory } from "@app/services/identity-ua/identity-ua-dal";
import { identityUaServiceFactory } from "@app/services/identity-ua/identity-ua-service";
import { identityV2DALFactory } from "@app/services/identity-v2/identity-dal";
import { identityMembershipV2DALFactory } from "@app/services/identity-v2/identity-membership-dal";
import { identityV2ServiceFactory } from "@app/services/identity-v2/identity-service";
import { identityDALFactory } from "@app/services/identity/identity-dal";
import { identityMetadataDALFactory } from "@app/services/identity/identity-metadata-dal";
import { identityOrgDALFactory } from "@app/services/identity/identity-org-dal";
import { identityServiceFactory } from "@app/services/identity/identity-service";
import { integrationAuthDALFactory } from "@app/services/integration-auth/integration-auth-dal";
import { integrationAuthServiceFactory } from "@app/services/integration-auth/integration-auth-service";
import { integrationDALFactory } from "@app/services/integration/integration-dal";
import { integrationDeprecationQueueFactory } from "@app/services/integration/integration-deprecation-queue";
import { integrationServiceFactory } from "@app/services/integration/integration-service";
import { legacyPkiDeprecationDALFactory } from "@app/services/legacy-pki-deprecation/legacy-pki-deprecation-dal";
import { legacyPkiDeprecationQueueFactory } from "@app/services/legacy-pki-deprecation/legacy-pki-deprecation-queue";
import { memberPermissionAuditServiceFactory } from "@app/services/member-permission-audit/member-permission-audit-service";
import { membershipGroupDALFactory } from "@app/services/membership-group/membership-group-dal";
import { membershipGroupServiceFactory } from "@app/services/membership-group/membership-group-service";
import { membershipIdentityDALFactory } from "@app/services/membership-identity/membership-identity-dal";
import { membershipIdentityServiceFactory } from "@app/services/membership-identity/membership-identity-service";
import { membershipUserDALFactory } from "@app/services/membership-user/membership-user-dal";
import { membershipUserServiceFactory } from "@app/services/membership-user/membership-user-service";
import { applicationMembershipCleanupServiceFactory } from "@app/services/membership/application-membership-cleanup-service";
import { membershipDALFactory } from "@app/services/membership/membership-dal";
import { membershipRoleDALFactory } from "@app/services/membership/membership-role-dal";
import { projectAccessRevokeServiceFactory } from "@app/services/membership/project-access-revoke-service";
import { mfaRecoveryCodeDALFactory } from "@app/services/mfa-recovery-code/mfa-recovery-code-dal";
import { mfaRecoveryCodeServiceFactory } from "@app/services/mfa-recovery-code/mfa-recovery-code-service";
import { mfaSessionServiceFactory } from "@app/services/mfa-session/mfa-session-service";
import { microsoftTeamsIntegrationDALFactory } from "@app/services/microsoft-teams/microsoft-teams-integration-dal";
import { microsoftTeamsServiceFactory } from "@app/services/microsoft-teams/microsoft-teams-service";
import { projectMicrosoftTeamsConfigDALFactory } from "@app/services/microsoft-teams/project-microsoft-teams-config-dal";
import { oauthAuthorizationDALFactory } from "@app/services/oauth-client/oauth-authorization-dal";
import { oauthClientDALFactory } from "@app/services/oauth-client/oauth-client-dal";
import { oauthClientServiceFactory } from "@app/services/oauth-client/oauth-client-service";
import { objectStorageServiceFactory } from "@app/services/object-storage/object-storage-service";
import { offlineUsageReportDALFactory } from "@app/services/offline-usage-report/offline-usage-report-dal";
import { offlineUsageReportServiceFactory } from "@app/services/offline-usage-report/offline-usage-report-service";
import { oidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { projectAccessNotifierFactory } from "@app/services/org-admin/project-access-notifier";
import { orgAssetDALFactory } from "@app/services/org-asset/org-asset-dal";
import { orgMembershipDALFactory } from "@app/services/org-membership/org-membership-dal";
import { orgProductStatsDALFactory } from "@app/services/org-product-stats/org-product-stats-dal";
import { orgProductStatsServiceFactory } from "@app/services/org-product-stats/org-product-stats-service";
import { licenseOrgDeletedConsumerFactory } from "@app/services/org/license-org-deleted-consumer";
import { orgAccessReconcileConsumerFactory } from "@app/services/org/org-access-reconcile-consumer";
import { orgAccessSweepQueueFactory } from "@app/services/org/org-access-sweep-queue";
import { orgDALFactory } from "@app/services/org/org-dal";
import { orgDeletionServiceFactory } from "@app/services/org/org-deletion-service";
import { orgInviteQuotaFactory } from "@app/services/org/org-invite-quota";
import { orgServiceFactory } from "@app/services/org/org-service";
import { pkiAlertChannelDALFactory } from "@app/services/pki-alert-v2/pki-alert-channel-dal";
import { pkiAlertHistoryDALFactory } from "@app/services/pki-alert-v2/pki-alert-history-dal";
import { pkiAlertV2DALFactory } from "@app/services/pki-alert-v2/pki-alert-v2-dal";
import { pkiAlertV2QueueServiceFactory } from "@app/services/pki-alert-v2/pki-alert-v2-queue";
import { pkiAlertV2ServiceFactory } from "@app/services/pki-alert-v2/pki-alert-v2-service";
import { dailyExpiringPkiItemAlertQueueServiceFactory } from "@app/services/pki-alert/expiring-pki-item-alert-queue";
import { pkiAlertDALFactory } from "@app/services/pki-alert/pki-alert-dal";
import { pkiAlertServiceFactory } from "@app/services/pki-alert/pki-alert-service";
import { pkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";
import { pkiApplicationEnrollmentServiceFactory } from "@app/services/pki-application/pki-application-enrollment-service";
import { pkiApplicationMembershipServiceFactory } from "@app/services/pki-application/pki-application-membership-service";
import { pkiApplicationProfileDALFactory } from "@app/services/pki-application/pki-application-profile-dal";
import { pkiApplicationServiceFactory } from "@app/services/pki-application/pki-application-service";
import { pkiCollectionDALFactory } from "@app/services/pki-collection/pki-collection-dal";
import { pkiCollectionItemDALFactory } from "@app/services/pki-collection/pki-collection-item-dal";
import { pkiCollectionServiceFactory } from "@app/services/pki-collection/pki-collection-service";
import { pkiSubscriberDALFactory } from "@app/services/pki-subscriber/pki-subscriber-dal";
import { pkiSubscriberQueueServiceFactory } from "@app/services/pki-subscriber/pki-subscriber-queue";
import { pkiSubscriberServiceFactory } from "@app/services/pki-subscriber/pki-subscriber-service";
import { pkiSyncCleanupQueueServiceFactory } from "@app/services/pki-sync/pki-sync-cleanup-queue";
import { pkiSyncDALFactory } from "@app/services/pki-sync/pki-sync-dal";
import { pkiSyncHealthCheckQueueFactory } from "@app/services/pki-sync/pki-sync-health-check-queue";
import { pkiSyncQueueFactory } from "@app/services/pki-sync/pki-sync-queue";
import { pkiSyncServiceFactory } from "@app/services/pki-sync/pki-sync-service";
import { pkiTemplatesDALFactory } from "@app/services/pki-templates/pki-templates-dal";
import { pkiTemplatesServiceFactory } from "@app/services/pki-templates/pki-templates-service";
import { projectBotDALFactory } from "@app/services/project-bot/project-bot-dal";
import { projectBotServiceFactory } from "@app/services/project-bot/project-bot-service";
import { projectEnvDALFactory } from "@app/services/project-env/project-env-dal";
import { projectEnvQueueFactory } from "@app/services/project-env/project-env-queue";
import { projectEnvServiceFactory } from "@app/services/project-env/project-env-service";
import { projectFolderGrantDALFactory } from "@app/services/project-folder-grant/project-folder-grant-dal";
import { projectFolderGrantServiceFactory } from "@app/services/project-folder-grant/project-folder-grant-service";
import { projectKeyDALFactory } from "@app/services/project-key/project-key-dal";
import { projectKeyServiceFactory } from "@app/services/project-key/project-key-service";
import { projectMembershipDALFactory } from "@app/services/project-membership/project-membership-dal";
import { projectMembershipServiceFactory } from "@app/services/project-membership/project-membership-service";
import { projectAccessRequestDALFactory } from "@app/services/project/project-access-request-dal";
import { projectCleanupQueueFactory } from "@app/services/project/project-cleanup-queue";
import { projectDALFactory } from "@app/services/project/project-dal";
import { projectQueueFactory } from "@app/services/project/project-queue";
import { projectServiceFactory } from "@app/services/project/project-service";
import { reminderDALFactory } from "@app/services/reminder/reminder-dal";
import { dailyReminderQueueServiceFactory } from "@app/services/reminder/reminder-queue";
import { reminderServiceFactory } from "@app/services/reminder/reminder-service";
import { dailyResourceCleanUpQueueServiceFactory } from "@app/services/resource-cleanup/resource-cleanup-queue";
import { resourceMetadataDALFactory } from "@app/services/resource-metadata/resource-metadata-dal";
import { resourceMetadataServiceFactory } from "@app/services/resource-metadata/resource-metadata-service";
import { roleDALFactory } from "@app/services/role/role-dal";
import { secretBlindIndexDALFactory } from "@app/services/secret-blind-index/secret-blind-index-dal";
import { secretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { secretFolderServiceFactory } from "@app/services/secret-folder/secret-folder-service";
import { secretFolderVersionDALFactory } from "@app/services/secret-folder/secret-folder-version-dal";
import { secretImportDALFactory } from "@app/services/secret-import/secret-import-dal";
import { secretImportServiceFactory } from "@app/services/secret-import/secret-import-service";
import { secretReminderRecipientsDALFactory } from "@app/services/secret-reminder-recipients/secret-reminder-recipients-dal";
import { secretSharingDALFactory } from "@app/services/secret-sharing/secret-sharing-dal";
import { secretSharingServiceFactory } from "@app/services/secret-sharing/secret-sharing-service";
import { secretSyncDALFactory } from "@app/services/secret-sync/secret-sync-dal";
import { secretSyncQueueFactory } from "@app/services/secret-sync/secret-sync-queue";
import { secretSyncServiceFactory } from "@app/services/secret-sync/secret-sync-service";
import { secretTagDALFactory } from "@app/services/secret-tag/secret-tag-dal";
import { secretTagServiceFactory } from "@app/services/secret-tag/secret-tag-service";
import { secretV2BridgeDALFactory } from "@app/services/secret-v2-bridge/secret-v2-bridge-dal";
import { secretV2BridgeServiceFactory } from "@app/services/secret-v2-bridge/secret-v2-bridge-service";
import { secretVersionV2BridgeDALFactory } from "@app/services/secret-v2-bridge/secret-version-dal";
import { secretVersionV2TagBridgeDALFactory } from "@app/services/secret-v2-bridge/secret-version-tag-dal";
import { secretValidationRuleDALFactory } from "@app/services/secret-validation-rule/secret-validation-rule-dal";
import { secretValidationRuleServiceFactory } from "@app/services/secret-validation-rule/secret-validation-rule-service";
import { secretValueTrackingQueueFactory } from "@app/services/secret-value-tracking/secret-value-tracking-queue";
import { secretValueTrackingServiceFactory } from "@app/services/secret-value-tracking/secret-value-tracking-service";
import { secretDALFactory } from "@app/services/secret/secret-dal";
import { secretQueueFactory } from "@app/services/secret/secret-queue";
import { secretServiceFactory } from "@app/services/secret/secret-service";
import { secretVersionDALFactory } from "@app/services/secret/secret-version-dal";
import { secretVersionTagDALFactory } from "@app/services/secret/secret-version-tag-dal";
import { serviceTokenDALFactory } from "@app/services/service-token/service-token-dal";
import { serviceTokenServiceFactory } from "@app/services/service-token/service-token-service";
import {
  signerDALFactory,
  signerRequestDALFactory,
  signerServiceFactory,
  signingOperationDALFactory
} from "@app/services/signer";
import { signerMembershipServiceFactory } from "@app/services/signer-membership";
import { signerAutoRenewalQueueFactory } from "@app/services/signer/signer-auto-renewal-queue";
import { signerIssuanceJobDALFactory } from "@app/services/signer/signer-issuance-job-dal";
import { signerIssuanceServiceFactory } from "@app/services/signer/signer-issuance-service";
import { signerPolicyServiceFactory } from "@app/services/signer/signer-policy-service";
import { signerRevocationDALFactory } from "@app/services/signer/signer-revocation-dal";
import { projectSlackConfigDALFactory } from "@app/services/slack/project-slack-config-dal";
import { slackIntegrationDALFactory } from "@app/services/slack/slack-integration-dal";
import { slackServiceFactory } from "@app/services/slack/slack-service";
import { createSmtpOAuthProvisionCallback } from "@app/services/smtp/smtp-oauth";
import { smtpOAuthRefreshTokenDALFactory } from "@app/services/smtp/smtp-oauth-refresh-token-dal";
import { smtpOAuthRefreshTokenStoreFactory } from "@app/services/smtp/smtp-oauth-refresh-token-store";
import { TSmtpService } from "@app/services/smtp/smtp-service";
import { invalidateCacheQueueFactory } from "@app/services/super-admin/invalidate-cache-queue";
import { superAdminServiceFactory } from "@app/services/super-admin/super-admin-service";
import { telemetryDALFactory } from "@app/services/telemetry/telemetry-dal";
import { telemetryQueueServiceFactory } from "@app/services/telemetry/telemetry-queue";
import { telemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { totpConfigDALFactory } from "@app/services/totp/totp-config-dal";
import { totpServiceFactory } from "@app/services/totp/totp-service";
import { updateCheckServiceFactory } from "@app/services/update-check/update-check-queue";
import { userActivationDALFactory } from "@app/services/user-activation/user-activation-dal";
import { userActivationServiceFactory } from "@app/services/user-activation/user-activation-service";
import { userAliasDALFactory } from "@app/services/user-alias/user-alias-dal";
import { userEngagementServiceFactory } from "@app/services/user-engagement/user-engagement-service";
import { userDALFactory } from "@app/services/user/user-dal";
import { userServiceFactory } from "@app/services/user/user-service";
import { webAuthnCredentialDALFactory } from "@app/services/webauthn/webauthn-credential-dal";
import { webAuthnServiceFactory } from "@app/services/webauthn/webauthn-service";
import { webhookDALFactory } from "@app/services/webhook/webhook-dal";
import { webhookServiceFactory } from "@app/services/webhook/webhook-service";
import { workflowIntegrationDALFactory } from "@app/services/workflow-integration/workflow-integration-dal";
import { workflowIntegrationServiceFactory } from "@app/services/workflow-integration/workflow-integration-service";

import { ActorContextBuilder } from "../lib/actor-context-builder";
import { AuditConfigSource } from "../lib/audit-config-source";
import { findAccessedProjectAuditConfig } from "../lib/project-audit-context";
import { injectAuditLogInfo } from "../plugins/audit-log";
import { injectPermissionDeniedAuditLog } from "../plugins/audit-log-permission-denied";
import { injectActorContext } from "../plugins/auth/inject-actor-context";
import { injectAssumePrivilege } from "../plugins/auth/inject-assume-privilege";
import { injectIdentity } from "../plugins/auth/inject-identity";
import { identityLoginRateLimit } from "../plugins/identity-login-rate-limit";
import { injectPamProjectId } from "../plugins/inject-pam-project-id";
import { injectRateLimits } from "../plugins/inject-rate-limits";
import { forwardWritesToPrimary } from "../plugins/primary-forwarding-mode";
import { secretReadConcurrencyLimit } from "../plugins/secret-read-concurrency-limit";
import { secretsOrgBudget } from "../plugins/secrets-org-budget";

export const registerRoutes = async (
  server: FastifyZodProvider,
  {
    auditLogDb,
    db,
    smtp: smtpService,
    queue: queueService,
    keyStore,
    clickhouse,
    envConfig,
    domains,
    cronJob
  }: {
    auditLogDb?: Knex;
    db: Knex;
    smtp: TSmtpService;
    queue: TQueueServiceFactory;
    keyStore: TKeyStoreFactory;
    clickhouse: ClickHouseClient | null;
    envConfig: TEnvConfig;
    // Built in main(), before this plugin, so plugins registered beside it can use them too.
    domains: TDomains;
    cronJob: TCronJobFactory;
  }
) => {
  const appCfg = getConfig();

  const { usageMeteringService, licenseService } = domains.license;
  const { kmsDataKeyService, kmsKeyService, kmsRootKeyService } = domains.kmsCore;
  const { instanceConfigService } = domains.instanceConfigCore;
  const { organizationsService, orgPermissionService, ssoSessionService } = domains.organizations;
  const { projectsService } = domains.projects;
  const { actorGrantsService } = domains.accessControl;
  const { projectPermissionService } = domains.projects;
  const { secretsPermissionService } = domains.secrets;
  const { kmsPermissionService } = domains.kms;
  const { pamPermissionService } = domains.pam;
  const { applicationPermissionService } = domains.certManager;
  const { signerPermissionService } = domains.codeSigning;
  const { accessBundlePermissionService } = domains.agentVault;
  const eventEmitter = legacyEventEmitter(domains.events.eventEmitterService);
  const { certManagerService } = domains.certManager;
  const { inAppNotificationService } = domains.inAppNotifications;

  const smtpOAuthConfig = formatSmtpOAuthConfig();
  if (smtpOAuthConfig) {
    smtpService.useOAuthAccessTokens(
      createSmtpOAuthProvisionCallback(
        smtpOAuthConfig,
        smtpOAuthRefreshTokenStoreFactory({
          smtpOAuthRefreshTokenDAL: smtpOAuthRefreshTokenDALFactory(db),
          keyStore,
          kmsRootKeyService
        })
      )
    );
  }

  // An api-only deployment with no general-workers pod queues background work nobody consumes, so
  // the fleet reports itself in Redis and every api pod complains when the reports stop.
  const workerHeartbeat = workerHeartbeatFactory({ keyStore });
  if (envConfig.isGeneralWorkerRunModeEnabled) {
    workerHeartbeat.startReporting(RunMode.GeneralWorkers);
  }

  if (envConfig.isApiRunModeEnabled) {
    workerHeartbeat.startMonitoring(RunMode.GeneralWorkers);
  }

  // Reached from the gateway proxy layer in src/lib, which has no DI, so it is installed as a module
  // singleton rather than threaded through every call site.
  const gatewayLoadTracker = initGatewayLoadTracker(keyStore);

  if (envConfig.isApiRunModeEnabled) {
    await server.register(registerSecretScanningV2Webhooks, {
      prefix: "/secret-scanning/webhooks",
      instanceConfigService
    });
  }

  // db layers
  const userDAL = userDALFactory(db);
  const userAliasDAL = userAliasDALFactory(db);
  const authDAL = authDALFactory(db);
  const signupOnboardingResponseDAL = signupOnboardingResponseDALFactory(db);
  const authTokenDAL = tokenDALFactory(db);
  const orgDAL = orgDALFactory(db);
  const orgMembershipDAL = orgMembershipDALFactory(db);
  const userActivationDAL = userActivationDALFactory(db);

  const projectDAL = projectDALFactory(db);
  const projectAccessRequestDAL = projectAccessRequestDALFactory(db);
  const projectMembershipDAL = projectMembershipDALFactory(db);
  const projectEnvDAL = projectEnvDALFactory(db);
  const projectKeyDAL = projectKeyDALFactory(db);
  const projectBotDAL = projectBotDALFactory(db);

  const secretDAL = secretDALFactory(db);
  const secretTagDAL = secretTagDALFactory(db);
  const secretValidationRuleDAL = secretValidationRuleDALFactory(db);
  const folderDAL = secretFolderDALFactory(db);
  const folderVersionDAL = secretFolderVersionDALFactory(db);
  const secretImportDAL = secretImportDALFactory(db);
  const projectFolderGrantDAL = projectFolderGrantDALFactory(db);
  const secretVersionDAL = secretVersionDALFactory(db);
  const secretVersionTagDAL = secretVersionTagDALFactory(db);
  const secretBlindIndexDAL = secretBlindIndexDALFactory(db);

  const secretV2BridgeDAL = secretV2BridgeDALFactory({ db, keyStore });
  const secretVersionV2BridgeDAL = secretVersionV2BridgeDALFactory(db);
  const secretVersionTagV2BridgeDAL = secretVersionV2TagBridgeDALFactory(db);

  const reminderDAL = reminderDALFactory(db);

  const integrationDAL = integrationDALFactory(db);
  const offlineUsageReportDAL = offlineUsageReportDALFactory(db);
  const orgProductStatsDAL = orgProductStatsDALFactory(db);
  const insightsDAL = insightsDALFactory(db);
  const secretReadActivityDAL = secretReadActivityDALFactory(db);
  const integrationAuthDAL = integrationAuthDALFactory(db);
  const webhookDAL = webhookDALFactory(db);
  const serviceTokenDAL = serviceTokenDALFactory(db);

  const identityDAL = identityDALFactory(db);
  const identityV2DAL = identityV2DALFactory(db);
  const identityMembershipV2DAL = identityMembershipV2DALFactory(db);
  const identityMetadataDAL = identityMetadataDALFactory(db);
  const identityAccessTokenDAL = identityAccessTokenDALFactory(db);
  const identityAccessTokenRevocationDAL = identityAccessTokenRevocationDALFactory(db);
  const identityOrgMembershipDAL = identityOrgDALFactory(db);
  const identityGroupMembershipDAL = identityGroupMembershipDALFactory(db);
  const identityProjectDAL = identityProjectDALFactory(db);
  const identityAuthTemplateDAL = identityAuthTemplateDALFactory(db);

  const identityTokenAuthDAL = identityTokenAuthDALFactory(db);
  const identityUaDAL = identityUaDALFactory(db);
  const identityKubernetesAuthDAL = identityKubernetesAuthDALFactory(db);
  const identityUaClientSecretDAL = identityUaClientSecretDALFactory(db);
  const identityAliCloudAuthDAL = identityAliCloudAuthDALFactory(db);
  const identityTlsCertAuthDAL = identityTlsCertAuthDALFactory(db);
  const identityAwsAuthDAL = identityAwsAuthDALFactory(db);
  const identityGcpAuthDAL = identityGcpAuthDALFactory(db);
  const identityOciAuthDAL = identityOciAuthDALFactory(db);
  const identityOidcAuthDAL = identityOidcAuthDALFactory(db);
  const identityJwtAuthDAL = identityJwtAuthDALFactory(db);
  const identitySpiffeAuthDAL = identitySpiffeAuthDALFactory(db);
  const identityAzureAuthDAL = identityAzureAuthDALFactory(db);
  const identityLdapAuthDAL = identityLdapAuthDALFactory(db);

  const auditLogDAL = auditLogDALFactory(auditLogDb ?? db);
  const auditLogStreamDAL = auditLogStreamDALFactory(db);
  const auditLogSettingsDAL = auditLogSettingsDALFactory(db);
  const auditLogStreamOutboxDAL = auditLogStreamOutboxDALFactory(db);
  const trustedIpDAL = trustedIpDALFactory(db);
  const telemetryDAL = telemetryDALFactory(db);
  const appConnectionDAL = appConnectionDALFactory(db);
  const hsmConnectorDAL = hsmConnectorDALFactory(db);
  const secretSyncDAL = secretSyncDALFactory(db, folderDAL);
  const pamSessionDAL = pamSessionDALFactory(db);
  const pamAccountDAL = pamAccountDALFactory(db);

  const auditLogSettingsService = auditLogSettingsServiceFactory({
    orgPermissionService,
    projectPermissionService,
    auditLogSettingsDAL,
    orgDAL,
    projectDAL,
    licenseService,
    keyStore
  });

  // Every actor context carries its org's audit configuration; see server/lib/actor-context-builder.ts.
  const auditConfigSource = new AuditConfigSource(
    licenseService,
    projectDAL,
    auditLogSettingsService,
    findAccessedProjectAuditConfig
  );
  const actorContextService = new ActorContextBuilder(domains.organizations.actorContextService, auditConfigSource);

  const deferredGatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPAMConnectionDetails"> = {
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    getPAMConnectionDetails: (dto) => gatewayV2Service.getPAMConnectionDetails(dto)
  };

  // ee db layer ops
  const samlConfigDAL = samlConfigDALFactory(db);
  const scimDAL = scimDALFactory(db);
  const scimEventsDAL = scimEventsDALFactory(db);
  const ldapConfigDAL = ldapConfigDALFactory(db);
  const ldapGroupMapDAL = ldapGroupMapDALFactory(db);

  const oidcConfigDAL = oidcConfigDALFactory(db);
  const secretAccessApprovalPolicyDAL = secretAccessApprovalPolicyDALFactory(db);
  const secretAccessApprovalRequestDAL = secretAccessApprovalRequestDALFactory(db);

  const gitAppInstallSessionDAL = gitAppInstallSessionDALFactory(db);
  const gitAppOrgDAL = gitAppDALFactory(db);
  const groupDAL = groupDALFactory(db);
  const groupProjectDAL = groupProjectDALFactory(db);
  const userGroupMembershipDAL = userGroupMembershipDALFactory(db);
  const secretScanningDAL = secretScanningDALFactory(db);
  const secretSharingDAL = secretSharingDALFactory(db);
  const orgAssetDAL = orgAssetDALFactory(db);
  const dynamicSecretDAL = dynamicSecretDALFactory(db);
  const dynamicSecretLeaseDAL = dynamicSecretLeaseDALFactory(db);
  const emailDomainDAL = emailDomainDALFactory(db);

  const slackIntegrationDAL = slackIntegrationDALFactory(db);
  const projectSlackConfigDAL = projectSlackConfigDALFactory(db);
  const workflowIntegrationDAL = workflowIntegrationDALFactory(db);
  const totpConfigDAL = totpConfigDALFactory(db);
  const webAuthnCredentialDAL = webAuthnCredentialDALFactory(db);
  const mfaRecoveryCodeDAL = mfaRecoveryCodeDALFactory(db);

  const externalGroupOrgRoleMappingDAL = externalGroupOrgRoleMappingDALFactory(db);

  const resourceMetadataDAL = resourceMetadataDALFactory(db);
  const kmipClientDAL = kmipClientDALFactory(db);
  const kmipClientCertificateDAL = kmipClientCertificateDALFactory(db);
  const kmipOrgConfigDAL = kmipOrgConfigDALFactory(db);
  const kmipOrgServerCertificateDAL = kmipOrgServerCertificateDALFactory(db);

  const secretReminderRecipientsDAL = secretReminderRecipientsDALFactory(db);
  const githubOrgSyncDAL = githubOrgSyncDALFactory(db);
  const gitHubAppDAL = gitHubAppDALFactory(db);
  const honeyTokenConfigDAL = honeyTokenConfigDALFactory(db);
  const honeyTokenDAL = honeyTokenDALFactory(db);
  const honeyTokenEventDAL = honeyTokenEventDALFactory(db);

  const proxiedServiceDAL = proxiedServiceDALFactory(db);
  const proxiedServiceCredentialDAL = proxiedServiceCredentialDALFactory(db);
  const orgAgentProxyConfigDAL = orgAgentProxyConfigDALFactory(db);

  const secretRotationV2DAL = secretRotationV2DALFactory(db, folderDAL);
  const microsoftTeamsIntegrationDAL = microsoftTeamsIntegrationDALFactory(db);
  const projectMicrosoftTeamsConfigDAL = projectMicrosoftTeamsConfigDALFactory(db);
  const secretScanningV2DAL = secretScanningV2DALFactory(db);
  const keyValueStoreDAL = keyValueStoreDALFactory(db);

  const membershipDAL = membershipDALFactory(db);
  const membershipUserDAL = membershipUserDALFactory(db);
  const membershipIdentityDAL = membershipIdentityDALFactory(db);
  const membershipGroupDAL = membershipGroupDALFactory(db);
  const additionalPrivilegeDAL = additionalPrivilegeDALFactory(db);
  const folderPermissionDAL = folderPermissionDALFactory(db);
  const membershipRoleDAL = membershipRoleDALFactory(db);
  const approvalPolicyDAL = approvalPolicyDALFactory(db);
  const approvalPolicyStepsDAL = approvalPolicyStepsDALFactory(db);
  const approvalPolicyStepApproversDAL = approvalPolicyStepApproversDALFactory(db);
  const approvalPolicyBypassersDAL = approvalPolicyBypassersDALFactory(db);
  const approvalPolicyAutoApprovalDAL = approvalPolicyAutoApprovalDALFactory(db);
  const approvalPolicySecretEnvironmentDAL = approvalPolicySecretEnvironmentDALFactory(db);
  const approvalRequestDAL = approvalRequestDALFactory(db);
  const delegatedApprovalPolicyDAL = delegatedApprovalPolicyDALFactory(db);
  const delegatedApprovalRequestDAL = delegatedApprovalRequestDALFactory(db);
  const secretChangePolicyDAL = secretChangePolicyDALFactory(db);
  const roleDAL = roleDALFactory(db);
  const pkiAlertHistoryDAL = pkiAlertHistoryDALFactory(db);
  const pkiAlertChannelDAL = pkiAlertChannelDALFactory(db);
  const pkiAlertV2DAL = pkiAlertV2DALFactory(db);

  const appConnectionCredentialRotationDAL = appConnectionCredentialRotationDALFactory(db);

  // New event bus for inter-container communication
  const eventBusService = eventBusServiceFactory({ redis: server.redis });

  // Project events service (publishes via event bus for inter-container communication)
  const projectEventsService = projectEventsServiceFactory({ eventBus: eventBusService });

  const assumePrivilegeService = assumePrivilegeServiceFactory({
    projectPermissionService,
    actorContextService,
    identityDAL,
    userDAL
  });

  // Project events SSE service (for clients to subscribe to secret mutation events)
  const projectEventsSSEService = projectEventsSSEServiceFactory({
    secretsPermissionService,
    actorContextService,
    projectEventsService,
    licenseService,
    keyStore,
    projectEnvDAL
  });

  const tokenService = tokenServiceFactory({
    tokenDAL: authTokenDAL,
    userDAL,
    membershipUserDAL,
    orgDAL,
    actorContextService,
    keyStore
  });
  const emailDispatchGuard = emailDispatchGuardFactory({ keyStore });

  const agentVaultPersonalValueDAL = agentVaultPersonalValueDALFactory(db);

  const applicationMembershipCleanupService = applicationMembershipCleanupServiceFactory({
    membershipService: domains.accessControl.membershipService,
    approvalPolicyDAL,
    agentVaultPersonalValueDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL
  });

  const oauthClientDAL = oauthClientDALFactory(db);
  const oauthAuthorizationDAL = oauthAuthorizationDALFactory(db);

  const alertChannelRecipientDAL = alertChannelRecipientDALFactory(db);

  const projectAccessRevokeService = projectAccessRevokeServiceFactory({
    membershipService: domains.accessControl.membershipService,
    eventBusService,
    projectKeyDAL,
    applicationMembershipCleanupService,
    alertChannelRecipientDAL,
    pamSessionDAL,
    gatewayV2Service: deferredGatewayV2Service
  });

  const identityAccessTokenService = identityAccessTokenServiceFactory({
    identityAccessTokenDAL,
    identityAccessTokenRevocationDAL,
    identityDAL,
    orgDAL,
    keyStore
  });

  const membershipGroupService = membershipGroupServiceFactory({
    projectMembershipService: domains.projectManagement.projectMembershipService,
    orgMembershipService: domains.organizations.orgMembershipService,
    eventBusService,
    secretsPermissionService,
    membershipGroupDAL,
    approvalPolicyDAL,
    approvalRequestDAL,
    orgDAL,
    groupDAL,
    usageMeteringService,
    applicationMembershipCleanupService,
    alertChannelRecipientDAL,
    additionalPrivilegeDAL,
    identityGroupMembershipDAL,
    userGroupMembershipDAL,
    identityAccessTokenService,
    eventEmitter,
    pamPermissionService,
    pamAccountDAL,
    pamSessionDAL,
    userDAL,
    gatewayV2Service: deferredGatewayV2Service
  });

  const folderPermissionService = folderPermissionServiceFactory({
    secretsPermissionService,
    additionalPrivilegeDAL,
    secretFolderDAL: folderDAL,
    folderPermissionDAL,
    licenseService,
    keyStore
  });

  const resourceMetadataService = resourceMetadataServiceFactory({
    secretsPermissionService,
    db,
    resourceMetadataDAL,
    folderDAL,
    projectEnvDAL,
    kmsDataKeyService
  });

  const externalKmsService = externalKmsServiceFactory({
    orgPermissionService,
    kmsKeyService,
    externalKmsService: domains.externalKms.externalKmsService,
    licenseService
  });

  const trustedIpService = trustedIpServiceFactory({
    projectPermissionService,
    licenseService,
    projectDAL,
    trustedIpDAL
  });

  const alertDAL = alertDALFactory(db);
  const alertChannelDAL = alertChannelDALFactory(db);
  const alertChannelMembershipDAL = alertChannelMembershipDALFactory(db);
  const alertHistoryDAL = alertHistoryDALFactory(db);
  const alertSlackMessageDAL = alertSlackMessageDALFactory(db);
  const approvalRequestSlackMessageDAL = approvalRequestSlackMessageDALFactory(db);
  const certManagerCertificateAlertDAL = certManagerCertificateAlertDALFactory(db);
  const certManagerCaAlertDAL = certManagerCaAlertDALFactory(db);
  const certManagerProjectResolver = certManagerProjectResolverFactory({
    orgDAL,
    projectDAL
  });
  const alertProviderRegistry = alertProviderRegistryFactory();
  alertProviderRegistry.register(
    identityCredentialAlertProviderFactory({
      orgPermissionService,
      projectPermissionService,
      identityCredentialAlertDAL: identityCredentialAlertDALFactory(db)
    })
  );
  alertProviderRegistry.register(
    auditLogStreamAlertProviderFactory({
      orgPermissionService,
      auditLogStreamAlertDAL: auditLogStreamAlertDALFactory(db)
    })
  );
  alertProviderRegistry.register(
    gatewayAlertProviderFactory({
      gatewayAlertDAL: gatewayAlertDALFactory(db),
      orgPermissionService
    })
  );
  alertProviderRegistry.register(
    secretReminderAlertProviderFactory({
      secretsPermissionService,
      secretReminderAlertDAL: secretReminderAlertDALFactory(db),
      folderDAL
    })
  );
  alertProviderRegistry.register(
    secretRotationAlertProviderFactory({
      secretsPermissionService,
      secretRotationAlertDAL: secretRotationAlertDALFactory(db),
      folderDAL
    })
  );
  alertProviderRegistry.register(
    honeyTokenAlertProviderFactory({
      secretsPermissionService,
      honeyTokenAlertDAL: honeyTokenAlertDALFactory(db),
      folderDAL
    })
  );
  alertProviderRegistry.register(
    secretSyncAlertProviderFactory({
      secretsPermissionService,
      secretSyncAlertDAL: secretSyncAlertDALFactory(db),
      folderDAL
    })
  );
  alertProviderRegistry.register(
    certManagerApplicationAlertProviderFactory({
      applicationPermissionService,
      certManagerCertificateAlertDAL,
      licenseService
    })
  );
  alertProviderRegistry.register(
    certManagerAlertProviderFactory({
      projectPermissionService,
      certManagerCertificateAlertDAL,
      licenseService,
      certManagerProjectResolver
    })
  );
  alertProviderRegistry.register(
    certManagerSignerAlertProviderFactory({
      projectPermissionService,
      certManagerSignerAlertDAL: certManagerSignerAlertDALFactory(db),
      licenseService,
      certManagerProjectResolver
    })
  );
  alertProviderRegistry.register(
    certManagerCaAlertProviderFactory({
      projectPermissionService,
      certManagerCaAlertDAL,
      licenseService,
      certManagerProjectResolver
    })
  );
  alertProviderRegistry.register(
    secretScanningAlertProviderFactory({
      secretScanningAlertDAL: secretScanningAlertDALFactory(db),
      projectPermissionService
    })
  );
  alertProviderRegistry.register(
    pamFolderAlertProviderFactory({
      projectPermissionService,
      pamPermissionService,
      pamFolderAlertDAL: pamFolderAlertDALFactory(db),
      licenseService
    })
  );
  const alertRecipientResolver = alertRecipientResolverFactory({
    userDAL,
    userGroupMembershipDAL,
    orgDAL,
    projectDAL,
    projectMembershipDAL,
    groupProjectDAL,
    emailDomainDAL
  });
  const alertMessageResolution = alertMessageResolutionFactory({
    alertProviderRegistry,
    alertSlackMessageDAL,
    slackIntegrationDAL,
    kmsDataKeyService
  });
  const alertEngine = alertEngineFactory({
    alertChannelDAL,
    alertChannelRecipientDAL,
    alertHistoryDAL,
    alertProviderRegistry,
    alertRecipientResolver,
    kmsDataKeyService,
    smtpService,
    slackIntegrationDAL,
    alertSlackMessageDAL,
    alertMessageResolution,
    eventEmitter
  });
  const alertQueue = alertQueueServiceFactory({
    cronJob,
    queueService,
    alertDAL,
    alertHistoryDAL,
    alertSlackMessageDAL,
    alertProviderRegistry,
    alertEngine
  });
  domains.events.registerConsumer(
    alertEventConsumerFactory({
      alertDAL,
      alertEngine,
      alertProviderRegistry
    })
  );
  domains.events.registerConsumer(
    alertMessageResolutionConsumerFactory({
      alertProviderRegistry,
      alertMessageResolution
    })
  );
  domains.events.registerConsumer(
    approvalSlackDmResolutionConsumerFactory({
      alertProviderRegistry,
      approvalRequestSlackMessageDAL,
      slackIntegrationDAL,
      kmsDataKeyService
    })
  );

  const alertChannelService = alertChannelServiceFactory({
    alertChannelDAL,
    alertChannelRecipientDAL,
    orgDAL,
    projectDAL,
    groupDAL,
    emailDomainDAL,
    slackIntegrationDAL,
    orgPermissionService
  });
  const alertService = alertServiceFactory({
    alertDAL,
    alertChannelDAL,
    alertChannelMembershipDAL,
    alertChannelRecipientDAL,
    alertChannelService,
    kmsDataKeyService,
    alertProviderRegistry,
    alertHistoryDAL,
    alertSlackMessageDAL
  });
  const honeyTokenCleanupService = honeyTokenCleanupServiceFactory({
    honeyTokenDAL,
    honeyTokenConfigDAL,
    appConnectionDAL,
    kmsDataKeyService,
    instanceConfigService,
    alertService
  });
  const honeyTokenCleanupQueue = honeyTokenCleanupQueueFactory({
    honeyTokenDAL,
    honeyTokenCleanupService,
    alertService,
    queueService
  });
  const alertChannelTestService = alertChannelTestServiceFactory({
    alertChannelDAL,
    alertDAL,
    alertRecipientResolver,
    alertChannelService,
    alertProviderRegistry,
    kmsDataKeyService,
    smtpService,
    slackIntegrationDAL,
    keyStore
  });

  const auditLogStreamOutboxService = auditLogStreamOutboxServiceFactory({
    auditLogStreamOutboxDAL,
    auditLogStreamDAL,
    projectDAL,
    kmsDataKeyService,
    keyStore,
    queueService,
    eventEmitter
  });

  const auditLogStreamOutboxQueue = auditLogStreamOutboxQueueFactory({
    queueService,
    cronJob,
    auditLogStreamOutboxService
  });

  const auditLogQueue = auditLogQueueServiceFactory({
    auditLogRecorderService: domains.auditLog.auditLogRecorderService,
    auditConfigSource
  });
  // Until log streams are a domain, ingestion hands each stored batch to the legacy outbox.
  if (appCfg.AUDIT_LOG_STREAMS_ENABLED) {
    domains.auditLogEe.registerConsumer({
      name: "audit-log-stream-outbox",
      deliver: (rows) => auditLogStreamOutboxService.enqueueForLogs(rows)
    });
  }
  await domains.auditLogEe.start();

  const announcementService = announcementServiceFactory({ userDAL, keyStore });

  const clickhouseAuditLogDAL = clickhouse
    ? clickhouseAuditLogDALFactory(clickhouse, db, envConfig.CLICKHOUSE_AUDIT_LOG_TABLE_NAME)
    : undefined;

  const certificateDAL = certificateDALFactory(db);
  const certificateRequestDAL = certificateRequestDALFactory(db);
  const auditLogService = auditLogServiceFactory({
    orgPermissionService,
    projectPermissionService,
    auditLogDAL,
    instanceConfigService,
    clickhouseAuditLogDAL,
    auditLogQueue,
    auditLogSettingsService,
    licenseService,
    queueService,
    keyStore,
    smtpService,
    userDAL,
    inAppNotificationService,
    certificateDAL,
    certificateRequestDAL,
    resolvePamAuditScope: pamAuditLogScopeResolverFactory({
      projectPermissionService,
      projectDAL,
      pamPermissionService,
      pamAccountDAL
    })
  });

  const membershipIdentityService = membershipIdentityServiceFactory({
    orgMembershipService: domains.organizations.orgMembershipService,
    projectMembershipService: domains.projectManagement.projectMembershipService,
    membershipService: domains.accessControl.membershipService,
    orgPermissionService,
    secretsPermissionService,
    identityDAL,
    membershipIdentityDAL,
    orgDAL,
    usageMeteringService,
    applicationMembershipCleanupService,
    projectDAL,
    keyStore,
    alertService,
    identityAccessTokenService,
    projectAccessRevokeService,
    auditLogService
  });

  const oidcIssuerService = oidcIssuerServiceFactory({ kmsKeyService, keyStore, auditLogService });

  const orgInviteQuota = orgInviteQuotaFactory({ keyStore, licenseService, orgMembershipDAL });
  const membershipUserService = membershipUserServiceFactory({
    projectMembershipService: domains.projectManagement.projectMembershipService,
    projectRoleService: domains.projectManagement.projectRoleService,
    orgPermissionService,
    secretsPermissionService,
    orgInviteQuota,
    licenseService,
    instanceConfigService,
    usageMeteringService,
    membershipRoleDAL,
    alertChannelRecipientDAL,
    membershipUserDAL,
    orgDAL,
    roleDAL,
    userDAL,
    projectDAL,
    smtpService,
    tokenService,
    userAliasDAL,
    projectAccessRequestDAL,
    applicationMembershipCleanupService,
    emailDomainDAL,
    oidcConfigDAL,
    samlConfigDAL,
    ldapConfigDAL,
    keyStore
  });

  const oauthClientService = oauthClientServiceFactory({
    oauthAuthorizationDAL,
    actorContextService,
    ssoSessionService,
    orgPermissionService,
    oauthClientDAL,
    keyStore,
    tokenService,
    orgDAL,
    userDAL,
    oidcConfigDAL,
    userAliasDAL,
    auditLogService
  });

  // samlService is created after loginService (below) due to dependency on processProviderCallback
  const groupService = groupServiceFactory({
    eventBusService,
    orgPermissionService,
    identityDAL,
    membershipDAL,
    identityGroupMembershipDAL,
    userDAL,
    groupDAL,
    orgDAL,
    userGroupMembershipDAL,
    projectDAL,
    projectBotDAL,
    projectKeyDAL,
    additionalPrivilegeDAL,
    licenseService,
    usageMeteringService,
    oidcConfigDAL,
    membershipGroupDAL,
    pamPermissionService,
    identityAccessTokenService,
    alertChannelRecipientDAL,
    eventEmitter,
    membershipGroupService,
    pamAccountDAL,
    pamSessionDAL,
    gatewayV2Service: deferredGatewayV2Service,
    agentVaultPersonalValueDAL
  });
  const groupProjectService = groupProjectServiceFactory({
    projectPermissionService,
    groupDAL
  });

  const folderCommitChangesDAL = folderCommitChangesDALFactory(db);
  const folderCheckpointDAL = folderCheckpointDALFactory(db);
  const folderCheckpointResourcesDAL = folderCheckpointResourcesDALFactory(db);
  const folderTreeCheckpointDAL = folderTreeCheckpointDALFactory(db);
  const folderCommitDAL = folderCommitDALFactory(db);
  const folderTreeCheckpointResourcesDAL = folderTreeCheckpointResourcesDALFactory(db);

  const folderCommitQueueService = folderCommitQueueServiceFactory({
    queueService,
    folderTreeCheckpointDAL,
    keyStore,
    folderTreeCheckpointResourcesDAL,
    folderCommitDAL,
    folderDAL
  });
  const folderCommitService = folderCommitServiceFactory({
    secretsPermissionService,
    eventEmitter,
    folderCommitDAL,
    folderCommitChangesDAL,
    folderCheckpointDAL,
    folderTreeCheckpointDAL,
    userDAL,
    identityDAL,
    folderDAL,
    folderVersionDAL,
    secretVersionV2BridgeDAL,
    projectDAL,
    folderCheckpointResourcesDAL,
    secretV2BridgeDAL,
    folderTreeCheckpointResourcesDAL,
    folderCommitQueueService,
    kmsDataKeyService,
    secretTagDAL,
    resourceMetadataDAL,
    licenseService
  });

  const telemetryService = telemetryServiceFactory({
    instanceConfigService,
    keyStore,
    licenseService,
    orgDAL,
    emailDomainDAL
  });
  const gatewayV2DAL = gatewayV2DalFactory(db);
  const telemetryQueue = telemetryQueueServiceFactory({
    instanceConfigService,
    keyStore,
    telemetryDAL,
    certManagerService,
    pamAccountDAL,
    gatewayV2DAL,
    projectsService,
    cronJob,
    telemetryService
  });
  const updateCheckService = updateCheckServiceFactory({
    cronJob,
    keyStore,
    licenseService
  });

  const scimService = scimServiceFactory({
    orgMembershipService: domains.organizations.orgMembershipService,
    eventBusService,
    orgPermissionService,
    licenseService,
    usageMeteringService,
    scimDAL,
    scimEventsDAL,
    userDAL,
    userAliasDAL,
    orgDAL,
    projectDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL,
    projectKeyDAL,
    projectBotDAL,
    smtpService,
    externalGroupOrgRoleMappingDAL,
    groupDAL,
    membershipGroupDAL,
    pamPermissionService,
    membershipRoleDAL,
    membershipUserDAL,
    additionalPrivilegeDAL,
    alertChannelRecipientDAL,
    projectAccessRevokeService,
    auditLogService,
    emailDomainDAL,
    telemetryService,
    pamSessionDAL,
    gatewayV2Service: deferredGatewayV2Service,
    eventEmitter,
    pamAccountDAL,
    agentVaultPersonalValueDAL
  });

  const githubOrgSyncConfigService = githubOrgSyncServiceFactory({
    eventBusService,
    orgPermissionService,
    licenseService,
    usageMeteringService,
    githubOrgSyncDAL,
    kmsDataKeyService,
    groupDAL,
    userGroupMembershipDAL,
    orgMembershipDAL,
    userAliasDAL,
    membershipRoleDAL,
    membershipGroupDAL,
    alertChannelRecipientDAL,
    auditLogService,
    orgDAL,
    eventEmitter,
    pamPermissionService,
    pamAccountDAL,
    pamSessionDAL,
    userDAL,
    gatewayV2Service: deferredGatewayV2Service,
    identityGroupMembershipDAL,
    agentVaultPersonalValueDAL
  });

  // gitHubAppService is created after gatewayPoolService (below) due to dependency on gateway services

  // ldapService is created after loginService (below) due to dependency on processProviderCallback

  const invalidateCacheQueue = invalidateCacheQueueFactory({
    keyStore,
    queueService
  });

  const mfaRecoveryCodeService = mfaRecoveryCodeServiceFactory({
    mfaRecoveryCodeDAL,
    userDAL,
    kmsRootKeyService
  });

  const projectBotService = projectBotServiceFactory({ projectPermissionService, projectBotDAL, projectDAL });

  const reminderService = reminderServiceFactory({
    secretsPermissionService,
    reminderDAL,
    eventEmitter,
    alertService,
    secretV2BridgeDAL,
    folderDAL
  });

  const orgDeletionService = orgDeletionServiceFactory({
    orgDAL,
    organizationsService,
    projectDAL,
    secretDAL,
    folderDAL,
    reminderService,
    honeyTokenCleanupService
  });

  const userService = userServiceFactory({
    eventBusService,
    orgPermissionService,
    actorContextService,
    ssoSessionService,
    userDAL,
    orgDAL,
    orgDeletionService,
    tokenService,
    groupProjectDAL,
    smtpService,
    userAliasDAL,
    membershipUserDAL,
    totpConfigDAL,
    webAuthnCredentialDAL,
    mfaRecoveryCodeService,
    usageMeteringService,
    alertChannelRecipientDAL,
    emailDomainDAL,
    pamSessionDAL,
    gatewayV2Service: deferredGatewayV2Service
  });

  const totpService = totpServiceFactory({
    totpConfigDAL,
    userDAL,
    kmsRootKeyService,
    keyStore,
    userService
  });

  const webAuthnService = webAuthnServiceFactory({
    webAuthnCredentialDAL,
    userDAL,
    tokenService,
    keyStore,
    userService
  });

  const mfaLockoutService = mfaLockoutServiceFactory({
    userDAL,
    tokenService,
    smtpService,
    keyStore
  });

  const mfaSessionService = mfaSessionServiceFactory({
    keyStore,
    tokenService,
    smtpService,
    totpService,
    mfaLockoutService
  });

  const loginService = authLoginServiceFactory({
    actorContextService,
    ssoSessionService,
    orgPermissionService,
    instanceConfigService,
    userDAL,
    userAliasDAL,
    smtpService,
    tokenService,
    orgDAL,
    totpService,
    mfaRecoveryCodeService,
    auditLogService,
    inAppNotificationService,
    membershipRoleDAL,
    membershipUserDAL,
    mfaLockoutService,
    userService
  });

  const samlService = samlConfigServiceFactory({
    eventBusService,
    orgPermissionService,
    instanceConfigService,
    oidcConfigDAL,
    ldapConfigDAL,
    auditLogService,
    identityMetadataDAL,
    additionalPrivilegeDAL,
    orgDAL,
    userDAL,
    userAliasDAL,
    samlConfigDAL,
    groupDAL,
    userGroupMembershipDAL,
    projectDAL,
    projectBotDAL,
    projectKeyDAL,
    licenseService,
    usageMeteringService,
    tokenService,
    smtpService,
    kmsDataKeyService,
    pamPermissionService,
    membershipRoleDAL,
    membershipGroupDAL,
    loginService,
    emailDomainDAL,
    telemetryService,
    alertChannelRecipientDAL,
    eventEmitter,
    keyStore,
    pamAccountDAL,
    pamSessionDAL,
    gatewayV2Service: deferredGatewayV2Service,
    identityGroupMembershipDAL,
    agentVaultPersonalValueDAL
  });

  const ldapService = ldapConfigServiceFactory({
    eventBusService,
    orgPermissionService,
    instanceConfigService,
    samlConfigDAL,
    oidcConfigDAL,
    auditLogService,
    additionalPrivilegeDAL,
    ldapConfigDAL,
    ldapGroupMapDAL,
    orgDAL,
    groupDAL,
    projectKeyDAL,
    projectDAL,
    projectBotDAL,
    userGroupMembershipDAL,
    userDAL,
    userAliasDAL,
    licenseService,
    usageMeteringService,
    tokenService,
    smtpService,
    kmsDataKeyService,
    membershipGroupDAL,
    pamPermissionService,
    membershipRoleDAL,
    loginService,
    emailDomainDAL,
    telemetryService,
    alertChannelRecipientDAL,
    eventEmitter,
    pamAccountDAL,
    pamSessionDAL,
    gatewayV2Service: deferredGatewayV2Service,
    identityGroupMembershipDAL,
    agentVaultPersonalValueDAL
  });
  const passwordService = authPaswordServiceFactory({
    tokenService,
    smtpService,
    authDAL,
    userDAL,
    totpConfigDAL,
    keyStore
  });

  const accountRecoveryService = accountRecoveryServiceFactory({
    tokenService,
    smtpService,
    userDAL,
    membershipUserDAL,
    emailDispatchGuard
  });

  const certificatePolicyDAL = certificatePolicyDALFactory(db);

  const orgService = orgServiceFactory({
    organizationsService,
    orgMembershipService: domains.organizations.orgMembershipService,
    eventBusService,
    instanceConfigService,
    orgPermissionService,
    actorContextService,
    ssoSessionService,
    orgInviteQuota,
    userAliasDAL,
    secretV2BridgeDAL,
    licenseService,
    usageMeteringService,
    orgDeletionService,
    samlConfigDAL,
    orgDAL,
    tokenService,
    projectDAL,
    projectMembershipDAL,
    orgMembershipDAL,
    smtpService,
    userDAL,
    groupDAL,
    oidcConfigDAL,
    ldapConfigDAL,
    loginService,
    membershipRoleDAL,
    membershipUserDAL,
    membershipDAL,
    roleDAL,
    projectAccessRevokeService,
    auditLogService,
    certificatePolicyDAL,
    pamSessionDAL,
    gatewayV2Service: deferredGatewayV2Service
  });

  const subOrgService = subOrgServiceFactory({
    subOrgService: domains.organizationsEe.subOrgService,
    usageMeteringService,
    membershipDAL,
    membershipRoleDAL,
    orgDAL,
    orgDeletionService,
    projectDAL,
    certificatePolicyDAL
  });

  const signupService = authSignupServiceFactory({
    tokenService,
    smtpService,
    authDAL,
    userDAL,
    userAliasDAL,
    orgDAL,
    orgService,
    loginService,
    emailDomainDAL,
    signupOnboardingResponseDAL,
    emailDispatchGuard,
    usageMeteringService
  });

  const microsoftTeamsService = microsoftTeamsServiceFactory({
    orgPermissionService,
    microsoftTeamsIntegrationDAL,
    workflowIntegrationDAL,
    kmsDataKeyService,
    instanceConfigService
  });

  const superAdminService = superAdminServiceFactory({
    orgMembershipService: domains.organizations.orgMembershipService,
    eventBusService,
    userDAL,
    identityDAL,
    userAliasDAL,
    emailDomainDAL,
    emailDomainService: domains.organizationsEe.emailDomainService,
    identityTokenAuthDAL,
    identityAccessTokenService,
    authService: loginService,
    instanceConfigService,
    orgService,
    keyStore,
    orgDAL,
    licenseService,
    usageMeteringService,
    kmsRootKeyService,
    microsoftTeamsService,
    invalidateCacheQueue,
    smtpService,
    tokenService,
    membershipRoleDAL,
    membershipUserDAL,
    alertChannelRecipientDAL,
    pamSessionDAL,
    gatewayV2Service: deferredGatewayV2Service,
    projectAccessRevokeService,
    auditLogService
  });

  const offlineUsageReportService = offlineUsageReportServiceFactory({
    offlineUsageReportDAL,
    licenseService
  });

  const orgProductStatsService = orgProductStatsServiceFactory({
    orgProductStatsDAL,
    keyStore,
    kmsKeyService
  });

  const projectAccessNotifier = projectAccessNotifierFactory({
    projectMembershipDAL,
    inAppNotificationService,
    smtpService
  });

  const secretScanningQueue = secretScanningQueueFactory({
    telemetryService,
    smtpService,
    secretScanningDAL,
    queueService,
    orgMembershipDAL: orgDAL
  });
  const secretScanningService = secretScanningServiceFactory({
    orgPermissionService,
    gitAppOrgDAL,
    gitAppInstallSessionDAL,
    secretScanningDAL,
    secretScanningQueue
  });

  const projectMembershipService = projectMembershipServiceFactory({
    projectMembershipService: domains.projectManagement.projectMembershipService,
    secretsPermissionService,
    projectMembershipDAL,
    projectDAL,
    userDAL,
    userAliasDAL,
    orgDAL,
    userGroupMembershipDAL,
    smtpService,
    projectKeyDAL,
    groupProjectDAL,
    secretReminderRecipientsDAL,
    usageMeteringService,
    inAppNotificationService,
    membershipUserDAL,
    approvalPolicyDAL,
    approvalRequestDAL,
    applicationMembershipCleanupService,
    keyStore,
    alertChannelRecipientDAL
  });

  const projectKeyService = projectKeyServiceFactory({
    projectPermissionService,
    projectKeyDAL,
    membershipUserDAL
  });

  const projectQueueService = projectQueueFactory({
    queueService,
    secretDAL,
    folderDAL,
    projectDAL,
    orgDAL,
    integrationAuthDAL,
    orgService,
    projectEnvDAL,
    userDAL,
    secretVersionDAL,
    projectKeyDAL,
    projectBotDAL,
    membershipService: domains.accessControl.membershipService
  });

  const certificateAuthorityDAL = certificateAuthorityDALFactory(db);
  const internalCertificateAuthorityDAL = internalCertificateAuthorityDALFactory(db);
  const caSigningConfigDAL = caSigningConfigDALFactory(db);
  const externalCertificateAuthorityDAL = externalCertificateAuthorityDALFactory(db);
  const certificateAuthorityCertDAL = certificateAuthorityCertDALFactory(db);
  const certificateAuthorityCrossSignedCertDAL = certificateAuthorityCrossSignedCertDALFactory(db);
  const certificateAuthoritySecretDAL = certificateAuthoritySecretDALFactory(db);
  const certificateAuthorityCrlDAL = certificateAuthorityCrlDALFactory(db);
  const certificateTemplateDAL = certificateTemplateDALFactory(db);
  const certificateTemplateEstConfigDAL = certificateTemplateEstConfigDALFactory(db);
  const certificateProfileDAL = certificateProfileDALFactory(db);
  const pkiApplicationDAL = pkiApplicationDALFactory(db);
  const pkiApplicationProfileDAL = pkiApplicationProfileDALFactory(db);
  const apiEnrollmentConfigDAL = apiEnrollmentConfigDALFactory(db);
  const estEnrollmentConfigDAL = estEnrollmentConfigDALFactory(db);
  const acmeEnrollmentConfigDAL = acmeEnrollmentConfigDALFactory(db);
  const scepEnrollmentConfigDAL = scepEnrollmentConfigDALFactory(db);
  const microsoftAutoenrollmentEnrollmentConfigDAL = microsoftAutoenrollmentEnrollmentConfigDALFactory(db);
  const scepTransactionDAL = scepTransactionDALFactory(db);
  const microsoftAutoenrollmentRequestDAL = microsoftAutoenrollmentRequestDALFactory(db);
  const scepDynamicChallengeDAL = scepDynamicChallengeDALFactory(db);
  const acmeAccountDAL = pkiAcmeAccountDALFactory(db);
  const acmeOrderDAL = pkiAcmeOrderDALFactory(db);
  const acmeAuthDAL = pkiAcmeAuthDALFactory(db);
  const acmeOrderAuthDAL = pkiAcmeOrderAuthDALFactory(db);
  const acmeChallengeDAL = pkiAcmeChallengeDALFactory(db);
  const certificateCleanupConfigDAL = certificateCleanupConfigDALFactory(db);
  const certificateInventoryViewDAL = certificateInventoryViewDALFactory(db);
  const certificateBodyDAL = certificateBodyDALFactory(db);
  const certificateSecretDAL = certificateSecretDALFactory(db);
  const certificateSyncDAL = certificateSyncDALFactory(db);

  const pkiAlertDAL = pkiAlertDALFactory(db);
  const pkiCollectionDAL = pkiCollectionDALFactory(db);
  const pkiCollectionItemDAL = pkiCollectionItemDALFactory(db);
  const pkiSubscriberDAL = pkiSubscriberDALFactory(db);
  const legacyPkiDeprecationDAL = legacyPkiDeprecationDALFactory(db);
  const pkiSyncDAL = pkiSyncDALFactory(db);
  const pkiTemplatesDAL = pkiTemplatesDALFactory(db);
  const pkiDiscoveryConfigDAL = pkiDiscoveryConfigDALFactory(db);
  const pkiCertificateInstallationDAL = pkiCertificateInstallationDALFactory(db);
  const pkiDiscoveryInstallationDAL = pkiDiscoveryInstallationDALFactory(db);
  const pkiCertificateInstallationCertDAL = pkiCertificateInstallationCertDALFactory(db);
  const pkiDiscoveryScanHistoryDAL = pkiDiscoveryScanHistoryDALFactory(db);

  const signerDAL = signerDALFactory(db);
  const signerRequestDAL = signerRequestDALFactory(db);
  const signingOperationDAL = signingOperationDALFactory(db);
  const signerIssuanceJobDAL = signerIssuanceJobDALFactory(db);
  const signerRevocationDAL = signerRevocationDALFactory(db);

  const instanceRelayConfigDAL = instanceRelayConfigDalFactory(db);
  const orgRelayConfigDAL = orgRelayConfigDalFactory(db);
  const relayDAL = relayDalFactory(db);
  const kmipServerDAL = kmipServerDALFactory(db);
  const resourceTokenAuthDAL = resourceTokenAuthDALFactory(db);
  const resourceAuthMethodDAL = resourceAuthMethodDALFactory(db);
  const resourceAwsAuthDAL = resourceAwsAuthDALFactory(db);
  const resourceGcpAuthDAL = resourceGcpAuthDALFactory(db);
  const resourceKubernetesAuthDAL = resourceKubernetesAuthDALFactory(db);
  const gatewayPoolDAL = gatewayPoolDalFactory(db);
  const gatewayPoolMembershipDAL = gatewayPoolMembershipDalFactory(db);

  const approvalRequestGrantsDAL = approvalRequestGrantsDALFactory(db);
  const approvalRequestStepsDAL = approvalRequestStepsDALFactory(db);
  const approvalRequestStepEligibleApproversDAL = approvalRequestStepEligibleApproversDALFactory(db);
  const secretChangeRequestDAL = secretChangeRequestDALFactory(db);
  const approvalRequestApprovalsDAL = approvalRequestApprovalsDALFactory(db);

  const orgGatewayConfigV2DAL = orgGatewayConfigV2DalFactory(db);

  const certificateTemplateService = certificateTemplateServiceFactory({
    projectPermissionService,
    certificateTemplateDAL,
    certificateTemplateEstConfigDAL,
    certificateAuthorityDAL,
    kmsDataKeyService,
    kmsKeyService,
    licenseService
  });

  const certificatePolicyService = certificatePolicyServiceFactory({
    projectPermissionService,
    applicationPermissionService,
    certificatePolicyDAL,
    projectDAL
  });

  const pkiApplicationService = pkiApplicationServiceFactory({
    projectPermissionService,
    applicationPermissionService,
    pkiApplicationDAL,
    pkiApplicationProfileDAL,
    membershipDAL,
    membershipRoleDAL,
    approvalPolicyDAL,
    approvalRequestDAL,
    pkiSyncDAL,
    alertService,
    certManagerCertificateAlertDAL
  });

  const pkiApplicationMembershipService = pkiApplicationMembershipServiceFactory({
    applicationPermissionService,
    pkiApplicationDAL,
    orgDAL,
    membershipDAL,
    membershipRoleDAL,
    userDAL,
    identityDAL,
    groupDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL,
    approvalPolicyDAL
  });

  const signerMembershipService = signerMembershipServiceFactory({
    signerPermissionService,
    signerDAL,
    orgDAL,
    membershipDAL,
    membershipRoleDAL,
    userDAL,
    identityDAL,
    groupDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL,
    approvalPolicyDAL
  });

  const agentVaultMemberDAL = agentVaultMemberDALFactory(db);
  const agentVaultAccessBundleDAL = agentVaultAccessBundleDALFactory(db);
  const agentVaultServiceDAL = agentVaultServiceDALFactory(db);
  const agentVaultServiceCustomHeaderDAL = agentVaultServiceCustomHeaderDALFactory(db);
  const agentVaultServiceSubstitutionDAL = agentVaultServiceSubstitutionDALFactory(db);
  const agentVaultVariableDAL = agentVaultVariableDALFactory(db);
  const agentVaultServiceVariableReferenceDAL = agentVaultServiceVariableReferenceDALFactory(db);
  const agentVaultPersonalValueReferenceDAL = agentVaultPersonalValueReferenceDALFactory(db);
  const agentVaultSessionDAL = agentVaultSessionDALFactory(db);
  const agentVaultSessionAccessBundleDAL = agentVaultSessionAccessBundleDALFactory(db);
  const agentVaultSessionInlineServiceDAL = agentVaultSessionInlineServiceDALFactory(db);
  const agentVaultSessionServiceDAL = agentVaultSessionServiceDALFactory(db);
  const agentVaultSessionSkillDAL = agentVaultSessionSkillDALFactory(db);
  const agentVaultSessionInlineSkillDAL = agentVaultSessionInlineSkillDALFactory(db);
  const agentVaultSessionStatsDAL = agentVaultSessionStatsDALFactory(db);
  const agentVaultLlmUsageDAL = agentVaultLlmUsageDALFactory(db);
  const agentVaultProxyDAL = agentVaultProxyDALFactory(db);
  const agentVaultResolveDAL = agentVaultResolveDALFactory(db);
  const agentVaultSessionLogConfigDAL = agentVaultSessionLogConfigDALFactory(db);
  const agentVaultDelegationDAL = agentVaultDelegationDALFactory(db);
  const agentVaultDelegationSubjectDAL = agentVaultDelegationSubjectDALFactory(db);
  const agentVaultSkillDAL = agentVaultSkillDALFactory(db);
  const agentVaultSkillVersionDAL = agentVaultSkillVersionDALFactory(db);
  const agentVaultSkillBundleDAL = agentVaultSkillBundleDALFactory(db);
  const agentVaultHookDAL = agentVaultHookDALFactory(db);

  const agentVaultOauthService = agentVaultOauthServiceFactory({
    accessBundlePermissionService,
    keyStore,
    kmsDataKeyService,
    agentVaultServiceDAL,
    agentVaultPersonalValueDAL,
    agentVaultVariableDAL,
    projectDAL,
    agentVaultSessionInlineServiceDAL
  });

  const agentVaultVariableService = agentVaultVariableServiceFactory({
    accessBundlePermissionService,
    agentVaultVariableDAL,
    agentVaultPersonalValueDAL,
    kmsDataKeyService,
    agentVaultOauthService
  });

  const agentVaultPersonalValueService = agentVaultPersonalValueServiceFactory({
    accessBundlePermissionService,
    agentVaultPersonalValueDAL,
    agentVaultPersonalValueReferenceDAL,
    agentVaultVariableDAL,
    agentVaultServiceDAL,
    agentVaultOauthService,
    kmsDataKeyService
  });

  const agentVaultSkillService = agentVaultSkillServiceFactory({
    actorContextService,
    accessBundlePermissionService,
    agentVaultSkillDAL,
    agentVaultSkillVersionDAL,
    agentVaultSkillBundleDAL,
    agentVaultAccessBundleDAL,
    kmsDataKeyService,
    agentVaultDelegationDAL,
    userDAL,
    orgDAL
  });

  const agentVaultHookService = agentVaultHookServiceFactory({
    agentVaultHookDAL,
    accessBundlePermissionService,
    kmsDataKeyService,
    licenseService
  });

  const agentVaultAccessBundleService = agentVaultAccessBundleServiceFactory({
    agentVaultAccessBundleDAL,
    accessBundlePermissionService,
    actorContextService,
    agentVaultServiceDAL,
    agentVaultServiceCustomHeaderDAL,
    agentVaultServiceSubstitutionDAL,
    agentVaultVariableDAL,
    agentVaultServiceVariableReferenceDAL,
    agentVaultPersonalValueDAL,
    agentVaultPersonalValueService,
    kmsDataKeyService,
    licenseService,
    agentVaultHookDAL,
    membershipDAL,
    membershipRoleDAL,
    agentVaultMemberDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL,
    agentVaultOauthService,
    userDAL,
    groupDAL,
    identityDAL,
    agentVaultDelegationDAL,
    orgDAL
  });

  const agentVaultSessionService = agentVaultSessionServiceFactory({
    accessBundlePermissionService,
    actorContextService,
    agentVaultSessionDAL,
    agentVaultHookDAL,
    agentVaultSessionAccessBundleDAL,
    agentVaultSessionInlineServiceDAL,
    agentVaultSessionServiceDAL,
    agentVaultSessionSkillDAL,
    agentVaultSessionInlineSkillDAL,
    agentVaultAccessBundleDAL,
    agentVaultServiceDAL,
    agentVaultVariableDAL,
    agentVaultSkillDAL,
    agentVaultSkillBundleDAL,
    agentVaultDelegationDAL,
    resourceMetadataDAL,
    agentVaultResolveDAL,
    userDAL,
    orgDAL,
    kmsDataKeyService,
    licenseService,
    agentVaultLlmUsageDAL
  });

  const agentVaultDelegationService = agentVaultDelegationServiceFactory({
    accessBundlePermissionService,
    actorContextService,
    identityDAL,
    userDAL,
    agentVaultDelegationDAL,
    agentVaultDelegationSubjectDAL,
    agentVaultAccessBundleDAL,
    agentVaultMemberDAL,
    membershipDAL,
    membershipRoleDAL,
    userGroupMembershipDAL
  });

  const agentVaultProjectResolver = agentVaultProjectResolverFactory({
    projectPermissionService,
    db,
    keyStore
  });

  const agentVaultMembershipService = agentVaultMembershipServiceFactory({
    projectPermissionService,
    agentVaultMemberDAL,
    membershipDAL,
    identityDAL,
    membershipRoleDAL,
    groupDAL,
    projectAccessRequestDAL,
    userDAL,
    userAliasDAL,
    orgDAL,
    agentVaultPersonalValueDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL
  });

  const pamProjectResolver = pamProjectResolverFactory({
    db,
    projectDAL,
    membershipDAL,
    membershipRoleDAL,
    keyStore,
    usageMeteringService
  });

  const auditLogStreamService = auditLogStreamServiceFactory({
    orgPermissionService,
    projectPermissionService,
    licenseService,
    auditLogStreamDAL,
    kmsDataKeyService,
    pamProjectResolver
  });

  const pamAccountTemplateDAL = pamAccountTemplateDALFactory(db);
  const pamFolderDAL = pamFolderDALFactory(db);
  const pamFolderNotificationConfigDAL = pamFolderNotificationConfigDALFactory(db);
  const pamDeviceVerificationDAL = pamDeviceVerificationDALFactory(db);

  const certManagerInstanceService = certManagerInstanceServiceFactory({
    orgPermissionService,
    db,
    orgDAL,
    projectDAL
  });

  const pkiAlertService = pkiAlertServiceFactory({
    projectPermissionService,
    pkiAlertDAL,
    pkiCollectionDAL,
    smtpService
  });

  const pkiCollectionService = pkiCollectionServiceFactory({
    projectPermissionService,
    pkiCollectionDAL,
    pkiCollectionItemDAL,
    certificateAuthorityDAL,
    certificateDAL
  });

  const integrationAuthService = integrationAuthServiceFactory({
    secretsPermissionService,
    integrationAuthDAL,
    integrationDAL,
    projectBotService,
    kmsDataKeyService,
    licenseService
  });

  // Populated after gatewayV2Service and gatewayPoolService exist; both depend on
  // resourceAuthMethodService, so the proxy resolver cannot be a constructor dependency.
  const gatewayProxyRegistry = gatewayProxyRegistryFactory();

  const resourceAuthMethodService = resourceAuthMethodServiceFactory({
    orgPermissionService,
    projectPermissionService,
    orgDAL,
    resourceAuthMethodDAL,
    resourceAwsAuthDAL,
    resourceGcpAuthDAL,
    resourceKubernetesAuthDAL,
    resourceTokenAuthDAL,
    kmsDataKeyService,
    gatewayV2DAL,
    gatewayPoolDAL,
    gatewayPoolMembershipDAL,
    relayDAL,
    kmipServerDAL,
    agentVaultProxyDAL,
    identityDAL,
    licenseService,
    gatewayProxyRegistry
  });

  const agentVaultProxyService = agentVaultProxyServiceFactory({
    identityDAL,
    projectPermissionService,
    accessBundlePermissionService,
    actorContextService,
    agentVaultProxyDAL,
    agentVaultResolveDAL,
    agentVaultServiceCustomHeaderDAL,
    agentVaultServiceSubstitutionDAL,
    agentVaultVariableDAL,
    agentVaultPersonalValueDAL,
    agentVaultSessionDAL,
    agentVaultSessionInlineServiceDAL,
    agentVaultSessionInlineSkillDAL,
    agentVaultDelegationDAL,
    agentVaultSessionLogConfigDAL,
    orgDAL,
    projectDAL,
    userDAL,
    kmsDataKeyService,
    licenseService,
    agentVaultAccessService: domains.agentVault.agentVaultAccessService,
    resourceAuthMethodService,
    agentVaultOauthService
  });

  const relayService = relayServiceFactory({
    orgPermissionService,
    instanceRelayConfigDAL,
    orgRelayConfigDAL,
    relayDAL,
    kmsDataKeyService,
    kmsRootKeyService,
    orgDAL,
    inAppNotificationService,
    smtpService,
    userDAL,
    resourceAuthMethodService,
    gatewayV2DAL
  });

  const kmipServerService = kmipServerServiceFactory({
    orgPermissionService,
    kmipServerDAL,
    resourceAuthMethodService
  });

  const gatewayV2Service = gatewayV2ServiceFactory({
    orgPermissionService,
    kmsDataKeyService,
    relayService,
    orgGatewayConfigV2DAL,
    gatewayV2DAL,
    relayDAL,
    orgDAL,
    inAppNotificationService,
    eventEmitter,
    appConnectionDAL,
    dynamicSecretDAL,
    identityKubernetesAuthDAL,
    pkiDiscoveryConfigDAL,
    pamAccountDAL,
    pamAccountTemplateDAL,
    resourceAuthMethodService
  });

  const gatewayPoolService = gatewayPoolServiceFactory({
    orgPermissionService,
    gatewayPoolDAL,
    gatewayPoolMembershipDAL,
    gatewayV2DAL,
    gatewayV2Service,
    licenseService,
    identityKubernetesAuthDAL,
    pkiDiscoveryConfigDAL,
    appConnectionDAL,
    dynamicSecretDAL
  });

  const appConnectionCredentialRotationService = appConnectionCredentialRotationServiceFactory({
    appConnectionCredentialRotationDAL,
    appConnectionDAL,
    keyStore,
    kmsDataKeyService,
    queueService,
    gatewayV2Service,
    gatewayPoolService
  });

  const appConnectionService = appConnectionServiceFactory({
    orgPermissionService,
    projectPermissionService,
    instanceConfigService,
    orgDAL,
    appConnectionDAL,
    kmsDataKeyService,
    licenseService,
    gatewayV2Service,
    gatewayPoolService,
    gatewayV2DAL,
    projectDAL,
    appConnectionCredentialRotationService,
    identityUaDAL,
    gitHubAppDAL,
    externalCertificateAuthorityDAL,
    certificateRequestDAL,
    keyStore,
    oidcIssuerService
  });

  const aiService = aiServiceFactory({
    orgPermissionService,
    orgDAL,
    appConnectionDAL,
    appConnectionService,
    kmsDataKeyService
  });

  const autoApprovalService = autoApprovalServiceFactory({
    approvalPolicyAutoApprovalDAL,
    appConnectionDAL,
    appConnectionService,
    aiService,
    kmsDataKeyService,
    gatewayV2Service,
    gatewayPoolService,
    membershipDAL,
    userDAL,
    groupDAL,
    userGroupMembershipDAL
  });

  const secretChangePolicyService = secretChangePolicyServiceFactory({
    secretsPermissionService,
    approvalPolicyDAL,
    approvalPolicyStepsDAL,
    approvalPolicyStepApproversDAL,
    approvalPolicyBypassersDAL,
    approvalPolicySecretEnvironmentDAL,
    approvalRequestDAL,
    secretChangePolicyDAL,
    projectEnvDAL,
    projectDAL,
    userDAL,
    secretImportDAL,
    folderDAL,
    licenseService,
    autoApprovalService
  });

  gatewayProxyRegistry.register(async ({ gatewayV2Id, gatewayPoolId, targetHost, targetPort }) => {
    if (gatewayPoolId) {
      return gatewayPoolService.getPlatformConnectionDetailsByPoolId({ poolId: gatewayPoolId, targetHost, targetPort });
    }
    if (!gatewayV2Id) return undefined;
    return gatewayV2Service.getPlatformConnectionDetailsByGatewayId({ gatewayId: gatewayV2Id, targetHost, targetPort });
  });

  const pamAccountTemplateService = pamAccountTemplateServiceFactory({
    orgPermissionService,
    projectPermissionService,
    instanceConfigService,
    orgDAL,
    pamAccountTemplateDAL,
    pamAccountDAL,
    gatewayV2DAL,
    gatewayPoolService,
    appConnectionDAL,
    kmsDataKeyService,
    licenseService
  });

  const pamSessionEventChunkDAL = pamSessionEventChunkDALFactory(db);

  // Wired after pamSessionDAL/gatewayV2Service: narrowing a member's access has to close the PAM
  // sessions that access was holding open.
  const pamMembershipService = pamMembershipServiceFactory({
    eventBusService,
    projectPermissionService,
    pamPermissionService,
    membershipDAL,
    membershipRoleDAL,
    approvalPolicyDAL,
    projectAccessRequestDAL,
    pamFolderDAL,
    pamAccountDAL,
    pamSessionDAL,
    userDAL,
    userAliasDAL,
    orgDAL,
    groupDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL,
    identityDAL,
    gatewayV2Service,
    usageMeteringService,
    licenseService
  });

  const pamSessionExpirationService = pamSessionExpirationServiceFactory({
    queueService,
    pamSessionDAL,
    projectDAL,
    telemetryService,
    userDAL,
    gatewayV2Service
  });

  const gitHubAppService = gitHubAppServiceFactory({
    orgPermissionService,
    projectPermissionService,
    actorContextService,
    gitHubAppDAL,
    kmsDataKeyService,
    keyStore,
    licenseService,
    gatewayV2Service,
    gatewayPoolService,
    gatewayV2DAL,
    auditLogService,
    userDAL,
    instanceConfigService
  });

  const secretSyncQueue = secretSyncQueueFactory({
    eventEmitter,
    alertService,
    queueService,
    cronJob,
    secretSyncDAL,
    folderDAL,
    projectEnvDAL,
    secretImportDAL,
    secretV2BridgeDAL,
    kmsDataKeyService,
    keyStore,
    auditLogService,
    projectDAL,
    projectMembershipDAL,
    projectBotDAL,
    secretDAL,
    folderCommitService,
    secretBlindIndexDAL,
    secretVersionDAL,
    secretTagDAL,
    secretVersionTagDAL,
    secretVersionV2BridgeDAL,
    secretVersionTagV2BridgeDAL,
    resourceMetadataDAL,
    appConnectionDAL,
    gitHubAppDAL,
    instanceConfigService,
    licenseService,
    gatewayV2Service,
    gatewayPoolService,
    inAppNotificationService,
    projectSlackConfigDAL,
    projectMicrosoftTeamsConfigDAL,
    microsoftTeamsService,
    telemetryService,
    projectFolderGrantDAL,
    orgDAL,
    userDAL,
    oidcIssuerService
  });

  const secretQueueService = secretQueueFactory({
    eventEmitter,
    keyStore,
    queueService,
    secretDAL,
    folderDAL,
    integrationAuthService,
    projectBotService,
    integrationDAL,
    secretImportDAL,
    projectEnvDAL,
    webhookDAL,
    auditLogService,
    identityDAL,
    userDAL,
    serviceTokenDAL,
    projectMembershipDAL,
    smtpService,
    projectDAL,
    projectBotDAL,
    secretVersionDAL,
    secretBlindIndexDAL,
    secretTagDAL,
    secretVersionTagDAL,
    kmsDataKeyService,
    secretVersionV2BridgeDAL,
    secretV2BridgeDAL,
    secretVersionTagV2BridgeDAL,
    integrationAuthDAL,
    projectKeyDAL,
    orgService,
    resourceMetadataDAL,
    folderCommitService,
    secretSyncQueue,
    reminderService,
    licenseService,
    membershipService: domains.accessControl.membershipService,
    telemetryService,
    projectEventsService,
    projectFolderGrantDAL,
    orgDAL
  });

  const secretValueTrackingQueue = secretValueTrackingQueueFactory({
    queueService,
    keyStore,
    projectDAL,
    orgDAL,
    folderDAL,
    secretV2BridgeDAL,
    kmsDataKeyService
  });

  const secretValueTrackingService = secretValueTrackingServiceFactory({
    orgPermissionService,
    secretsPermissionService,
    orgDAL,
    projectDAL,
    secretValueTrackingQueue
  });

  const dynamicSecretProviders = buildDynamicSecretProviders({
    gatewayV2Service,
    gatewayPoolService,
    projectDAL,
    instanceConfigService
  });

  const dynamicSecretQueueService = dynamicSecretLeaseQueueServiceFactory({
    queueService,
    dynamicSecretLeaseDAL,
    dynamicSecretProviders,
    dynamicSecretDAL,
    folderDAL,
    kmsDataKeyService,
    smtpService,
    userDAL,
    identityDAL,
    projectMembershipDAL,
    projectDAL
  });

  const projectService = projectServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    applicationPermissionService,
    projectDAL,
    projectsService,
    projectManagementService: domains.projectManagement.projectManagementService,
    projectRoleService: domains.projectManagement.projectRoleService,
    projectQueue: projectQueueService,
    secretValueTrackingService,
    userDAL,
    projectEnvDAL,
    orgDAL,
    projectMembershipDAL,
    folderDAL,
    licenseService,
    usageMeteringService,
    pkiSubscriberDAL,
    certificateAuthorityDAL,
    certificateDAL,
    pkiAlertDAL,
    pkiCollectionDAL,
    keyStore,
    kmsKeyService,
    certificateTemplateDAL,
    projectSlackConfigDAL,
    slackIntegrationDAL,
    projectMicrosoftTeamsConfigDAL,
    microsoftTeamsIntegrationDAL,
    projectTemplateService: domains.projectManagementEe.projectTemplateService,
    smtpService,
    inAppNotificationService,
    identityDAL,
    membershipIdentityDAL,
    membershipRoleDAL,
    membershipUserDAL,
    actorGrantsService,
    roleDAL,
    groupDAL,
    projectAccessRequestDAL,
    honeyTokenCleanupService,
    dynamicSecretLeaseDAL,
    dynamicSecretQueueService,
    secretV2BridgeDAL,
    honeyTokenDAL,
    secretSyncDAL
  });

  const projectEnvQueue = projectEnvQueueFactory({
    cronJob,
    queueService,
    projectEnvDAL,
    keyStore,
    auditLogService
  });

  const projectEnvService = projectEnvServiceFactory({
    secretsPermissionService,
    projectEnvDAL,
    webhookDAL,
    secretRotationV2DAL,
    secretImportDAL,
    keyStore,
    licenseService,
    folderDAL,
    approvalPolicySecretEnvironmentDAL
  });

  const secretTagService = secretTagServiceFactory({
    secretTagDAL,
    secretsPermissionService,
    secretV2BridgeDAL,
    licenseService
  });
  const secretValidationRuleService = secretValidationRuleServiceFactory({
    secretsPermissionService,
    secretValidationRuleDAL,
    projectEnvDAL,
    kmsDataKeyService,
    folderDAL,
    secretDAL: secretV2BridgeDAL,
    secretVersionV2BridgeDAL,
    projectDAL,
    licenseService
  });
  const secretImportService = secretImportServiceFactory({
    secretsPermissionService,
    eventEmitter,
    secretChangePolicyService,
    licenseService,
    projectBotService,
    projectFolderGrantDAL,
    orgDAL,
    projectEnvDAL,
    folderDAL,
    secretImportDAL,
    projectDAL,
    secretDAL,
    secretQueueService,
    secretV2BridgeDAL,
    kmsDataKeyService,
    keyStore
  });
  const projectFolderGrantService = projectFolderGrantServiceFactory({
    secretsPermissionService,
    projectFolderGrantDAL,
    folderDAL,
    projectDAL,
    orgDAL,
    secretV2BridgeDAL,
    licenseService
  });
  const secretChangeRequestService = secretChangeRequestServiceFactory({
    secretsPermissionService,
    eventEmitter,
    approvalRequestDAL,
    membershipUserDAL,
    approvalRequestStepsDAL,
    approvalRequestStepEligibleApproversDAL,
    approvalRequestApprovalsDAL,
    approvalPolicyDAL,
    secretChangeRequestDAL,
    secretChangePolicyService,
    autoApprovalService,
    licenseService,
    userGroupMembershipDAL,
    folderDAL,
    projectDAL,
    projectEnvDAL,
    kmsDataKeyService,
    secretV2BridgeDAL,
    secretVersionV2BridgeDAL,
    secretVersionTagV2BridgeDAL,
    secretTagDAL,
    resourceMetadataDAL,
    folderCommitService,
    secretQueueService,
    secretValidationRuleService,
    userDAL,
    identityDAL,
    projectSlackConfigDAL,
    projectMicrosoftTeamsConfigDAL,
    microsoftTeamsService,
    smtpService,
    inAppNotificationService,
    queueService,
    telemetryService
  });

  const secretV2BridgeService = secretV2BridgeServiceFactory({
    secretsPermissionService,
    eventEmitter,
    folderDAL,
    projectDAL,
    secretVersionDAL: secretVersionV2BridgeDAL,
    folderCommitService,
    secretQueueService,
    secretDAL: secretV2BridgeDAL,
    secretVersionTagDAL: secretVersionTagV2BridgeDAL,
    secretTagDAL,
    projectEnvDAL,
    secretImportDAL,
    secretChangePolicyService,
    secretChangeRequestService,
    kmsDataKeyService,
    resourceMetadataDAL,
    reminderService,
    keyStore,
    secretValidationRuleService,
    projectFolderGrantDAL,
    orgDAL
  });

  const secretService = secretServiceFactory({
    secretsPermissionService,
    folderDAL,
    secretVersionDAL,
    secretVersionTagDAL,
    secretBlindIndexDAL,
    projectDAL,
    secretDAL,
    secretTagDAL,
    secretQueueService,
    secretImportDAL,
    projectEnvDAL,
    projectBotService,
    secretChangePolicyService,
    secretV2BridgeService,
    secretChangeRequestService,
    licenseService,
    reminderService,
    secretVersionV2DAL: secretVersionV2BridgeDAL,
    secretV2BridgeDAL,
    kmsDataKeyService,
    userGroupMembershipDAL,
    identityGroupMembershipDAL,
    orgDAL,
    projectFolderGrantDAL
  });

  const folderService = secretFolderServiceFactory({
    secretsPermissionService,
    eventEmitter,
    additionalPrivilegeDAL,
    folderDAL,
    folderVersionDAL,
    projectEnvDAL,
    projectDAL,
    folderCommitService,
    secretChangePolicyService,
    secretV2BridgeDAL,
    kmsDataKeyService,
    secretVersionDAL: secretVersionV2BridgeDAL,
    secretTagDAL,
    secretVersionTagDAL: secretVersionTagV2BridgeDAL,
    resourceMetadataDAL,
    secretChangeRequestService,
    secretQueueService,
    secretSyncQueue,
    dynamicSecretDAL,
    secretRotationV2DAL,
    honeyTokenDAL,
    secretImportDAL,
    secretV2BridgeService,
    secretValidationRuleService,
    reminderService,
    keyStore,
    licenseService
  });

  const secretSharingService = secretSharingServiceFactory({
    orgPermissionService,
    secretSharingDAL,
    orgAssetDAL,
    orgDAL,
    kmsRootKeyService,
    smtpService,
    userDAL,
    identityDAL,
    licenseService
  });

  const secretAccessApprovalGlobalResource = secretAccessApprovalGlobalResourceFactory({
    approvalPolicyDAL,
    approvalRequestGrantsDAL,
    additionalPrivilegeDAL,
    membershipDAL
  });

  const secretReplicationService = secretReplicationServiceFactory({
    eventEmitter,
    secretTagDAL,
    secretVersionTagDAL,
    secretDAL,
    secretVersionDAL,
    secretImportDAL,
    keyStore,
    queueService,
    folderDAL,
    secretChangePolicyService,
    secretChangeRequestService,
    secretQueueService,
    projectBotService,
    kmsDataKeyService,
    secretV2BridgeDAL,
    secretVersionV2TagBridgeDAL: secretVersionTagV2BridgeDAL,
    secretVersionV2BridgeDAL,
    resourceMetadataDAL,
    folderCommitService,
    projectFolderGrantDAL,
    orgDAL
  });

  const integrationService = integrationServiceFactory({
    secretsPermissionService,
    folderDAL,
    integrationDAL,
    integrationAuthDAL,
    secretQueueService,
    integrationAuthService,
    projectBotService,
    secretV2BridgeDAL,
    secretImportDAL,
    secretDAL,
    kmsDataKeyService,
    projectFolderGrantDAL,
    orgDAL
  });

  const accessTokenQueue = accessTokenQueueServiceFactory({
    keyStore,
    identityAccessTokenDAL,
    queueService,
    serviceTokenDAL
  });

  const serviceTokenService = serviceTokenServiceFactory({
    secretsPermissionService,
    projectEnvDAL,
    serviceTokenDAL,
    userDAL,
    projectDAL,
    accessTokenQueue,
    smtpService,
    orgDAL,
    licenseService
  });

  const identityService = identityServiceFactory({
    orgPermissionService,
    instanceConfigService,
    identityDAL,
    identityOrgMembershipDAL,
    identityProjectDAL,
    licenseService,
    usageMeteringService,
    organizationsService,
    identityMetadataDAL,
    keyStore,
    orgDAL,
    membershipIdentityDAL,
    membershipIdentityService,
    membershipRoleDAL,
    alertService,
    identityAccessTokenService
  });

  const identityV2Service = identityV2ServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    instanceConfigService,
    membershipIdentityDAL,
    membershipRoleDAL,
    identityMetadataDAL,
    licenseService,
    usageMeteringService,
    identityDAL: identityV2DAL,
    identityMembershipV2DAL,
    identityAccessTokenService,
    keyStore,
    projectDAL,
    roleDAL,
    alertService
  });

  const identityProjectService = identityProjectServiceFactory({
    projectPermissionService,
    identityProjectDAL,
    membershipIdentityDAL
  });

  const identityAuthTemplateService = identityAuthTemplateServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    orgDAL,
    identityAuthTemplateDAL,
    identityLdapAuthDAL,
    identityKubernetesAuthDAL,
    identityOidcAuthDAL,
    gatewayV2DAL,
    gatewayPoolDAL,
    kmsDataKeyService,
    licenseService,
    auditLogService
  });

  const identityTokenAuthService = identityTokenAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityTokenAuthDAL,
    identityAccessTokenDAL,
    licenseService,
    orgDAL,
    keyStore,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const identityUaService = identityUaServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identityUaClientSecretDAL,
    identityUaDAL,
    licenseService,
    keyStore,
    orgDAL,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const identityKubernetesAuthService = identityKubernetesAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identityKubernetesAuthDAL,
    identityAuthTemplateDAL,
    identityAccessTokenDAL,
    licenseService,
    orgDAL,
    gatewayV2Service,
    gatewayV2DAL,
    kmsDataKeyService,
    keyStore,
    membershipIdentityDAL,
    gatewayPoolService,
    gatewayPoolDAL,
    identityAccessTokenService
  });
  const identityGcpAuthService = identityGcpAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identityGcpAuthDAL,
    orgDAL,
    identityAccessTokenDAL,
    licenseService,
    keyStore,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const identityAliCloudAuthService = identityAliCloudAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identityAccessTokenDAL,
    orgDAL,
    identityAliCloudAuthDAL,
    licenseService,
    keyStore,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const identityTlsCertAuthService = identityTlsCertAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identityAccessTokenDAL,
    identityTlsCertAuthDAL,
    licenseService,
    kmsDataKeyService,
    keyStore,
    membershipIdentityDAL,
    orgDAL,
    identityAccessTokenService
  });

  const identityAwsAuthService = identityAwsAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identityAccessTokenDAL,
    orgDAL,
    identityAwsAuthDAL,
    licenseService,
    keyStore,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const identityAzureAuthService = identityAzureAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identityAzureAuthDAL,
    orgDAL,
    identityAccessTokenDAL,
    licenseService,
    keyStore,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const identityOciAuthService = identityOciAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identityAccessTokenDAL,
    orgDAL,
    identityOciAuthDAL,
    licenseService,
    keyStore,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const pitService = pitServiceFactory({
    secretsPermissionService,
    folderCommitService,
    secretService,
    folderService,
    folderDAL,
    projectEnvDAL,
    secretChangeRequestService,
    secretChangePolicyService,
    projectDAL,
    secretV2BridgeService,
    secretV2BridgeDAL,
    folderCommitDAL,
    secretQueueService,
    licenseService
  });

  const identityOidcAuthService = identityOidcAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identityOidcAuthDAL,
    identityAuthTemplateDAL,
    orgDAL,
    identityAccessTokenDAL,
    licenseService,
    kmsDataKeyService,
    keyStore,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const identityJwtAuthService = identityJwtAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identityJwtAuthDAL,
    orgDAL,
    identityAccessTokenDAL,
    licenseService,
    kmsDataKeyService,
    keyStore,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const identitySpiffeAuthService = identitySpiffeAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityDAL,
    identitySpiffeAuthDAL,
    orgDAL,
    identityAccessTokenDAL,
    licenseService,
    kmsDataKeyService,
    keyStore,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const identityLdapAuthService = identityLdapAuthServiceFactory({
    orgPermissionService,
    projectPermissionService,
    secretsPermissionService,
    actorGrantsService,
    instanceConfigService,
    eventEmitter,
    identityLdapAuthDAL,
    orgDAL,
    kmsDataKeyService,
    identityAccessTokenDAL,
    licenseService,
    identityDAL,
    identityAuthTemplateDAL,
    keyStore,
    membershipIdentityDAL,
    identityAccessTokenService
  });

  const convertorService = convertorServiceFactory({
    membershipDAL,
    groupDAL
  });

  const pkiAlertV2Service = pkiAlertV2ServiceFactory({
    projectPermissionService,
    applicationPermissionService,
    pkiAlertV2DAL,
    pkiAlertChannelDAL,
    pkiAlertHistoryDAL,
    licenseService,
    smtpService,
    kmsDataKeyService,
    inAppNotificationService,
    projectMembershipDAL,
    projectDAL,
    pkiApplicationDAL
  });

  const pkiAlertV2Queue = pkiAlertV2QueueServiceFactory({
    queueService,
    cronJob,
    pkiAlertV2Service,
    pkiAlertV2DAL,
    pkiAlertHistoryDAL
  });

  const certificateAlertEventEmitter = certificateAlertEventEmitterFactory({
    eventEmitter,
    projectDAL
  });

  const certificateCleanupService = certificateCleanupServiceFactory({
    projectPermissionService,
    certificateCleanupConfigDAL
  });

  const certificateInventoryViewService = certificateInventoryViewServiceFactory({
    projectPermissionService,
    applicationPermissionService,
    certificateInventoryViewDAL,
    pkiApplicationDAL
  });

  const dynamicSecretService = dynamicSecretServiceFactory({
    secretsPermissionService,
    orgPermissionService,
    orgDAL,
    projectDAL,
    dynamicSecretQueueService,
    dynamicSecretDAL,
    dynamicSecretLeaseDAL,
    dynamicSecretProviders,
    folderDAL,
    licenseService,
    kmsDataKeyService,
    gatewayV2DAL,
    gatewayPoolService,
    resourceMetadataDAL
  });

  const dynamicSecretLeaseService = dynamicSecretLeaseServiceFactory({
    secretsPermissionService,
    projectDAL,
    dynamicSecretQueueService,
    dynamicSecretDAL,
    dynamicSecretLeaseDAL,
    dynamicSecretProviders,
    folderDAL,
    licenseService,
    kmsDataKeyService,
    userDAL,
    identityDAL,
    secretValidationRuleService
  });

  const healthAlert = healthAlertServiceFactory({
    gatewayV2Service,
    cronJob,
    relayService
  });

  const dailyReminderQueueService = dailyReminderQueueServiceFactory({
    reminderService,
    cronJob
  });

  domains.events.registerConsumer(
    orgAccessReconcileConsumerFactory({
      membershipService: domains.accessControl.membershipService,
      orgDAL,
      projectAccessRevokeService,
      auditLogService,
      usageMeteringService
    })
  );
  domains.events.registerConsumer(licenseOrgDeletedConsumerFactory({ envConfig, licenseService }));
  const orgAccessSweepQueue = orgAccessSweepQueueFactory({
    cronJob,
    orgDAL,
    eventEmitter
  });

  const integrationDeprecationQueue = integrationDeprecationQueueFactory({
    integrationDAL,
    orgDAL,
    projectMembershipDAL,
    smtpService,
    inAppNotificationService,
    keyStore,
    queueService,
    cronJob
  });

  const legacyPkiDeprecationQueue = legacyPkiDeprecationQueueFactory({
    legacyPkiDeprecationDAL,
    orgDAL,
    projectMembershipDAL,
    smtpService,
    inAppNotificationService,
    keyStore,
    queueService,
    cronJob
  });

  const dailyExpiringPkiItemAlert = dailyExpiringPkiItemAlertQueueServiceFactory({
    cronJob,
    pkiAlertService
  });

  const oidcService = oidcConfigServiceFactory({
    eventBusService,
    orgPermissionService,
    instanceConfigService,
    samlConfigDAL,
    ldapConfigDAL,
    additionalPrivilegeDAL,
    orgDAL,
    userDAL,
    userAliasDAL,
    licenseService,
    usageMeteringService,
    tokenService,
    smtpService,
    kmsDataKeyService,
    oidcConfigDAL,
    projectBotDAL,
    projectKeyDAL,
    projectDAL,
    userGroupMembershipDAL,
    groupDAL,
    auditLogService,
    membershipGroupDAL,
    pamPermissionService,
    membershipRoleDAL,
    loginService,
    emailDomainDAL,
    telemetryService,
    alertChannelRecipientDAL,
    eventEmitter,
    pamAccountDAL,
    pamSessionDAL,
    gatewayV2Service,
    identityGroupMembershipDAL,
    agentVaultPersonalValueDAL
  });

  const userActivationService = userActivationServiceFactory({
    orgPermissionService,
    userActivationDAL,
    orgDAL
  });

  const userEngagementService = userEngagementServiceFactory({
    userDAL,
    orgDAL
  });

  const slackService = slackServiceFactory({
    orgPermissionService,
    instanceConfigService,
    kmsDataKeyService,
    slackIntegrationDAL,
    workflowIntegrationDAL,
    alertChannelDAL
  });

  const workflowIntegrationService = workflowIntegrationServiceFactory({
    orgPermissionService,
    workflowIntegrationDAL
  });

  const cmekService = cmekServiceFactory({
    kmsPermissionService,
    kmsKeyService,
    licenseService,
    keyStore
  });

  const externalMigrationQueue = externalMigrationQueueFactory({
    actorContextService,
    userDAL,
    identityDAL,
    eventEmitter,
    projectEnvService,
    projectDAL,
    projectService,
    smtpService,
    kmsDataKeyService,
    projectEnvDAL,
    secretVersionDAL: secretVersionV2BridgeDAL,
    secretTagDAL,
    secretVersionTagDAL: secretVersionTagV2BridgeDAL,
    folderDAL,
    secretDAL: secretV2BridgeDAL,
    queueService,
    secretV2BridgeService,
    resourceMetadataDAL,
    folderCommitService,
    folderVersionDAL,
    inAppNotificationService,
    secretChangeRequestService,
    auditLogService,
    licenseService
  });

  const externalGroupOrgRoleMappingService = externalGroupOrgRoleMappingServiceFactory({
    orgPermissionService,
    licenseService,
    externalGroupOrgRoleMappingDAL,
    roleDAL
  });

  const delegatedApprovalCallbackService = delegatedApprovalCallbackServiceFactory({
    delegatedApprovalRequestDAL,
    approvalRequestDAL,
    kmsDataKeyService,
    eventEmitter
  });

  domains.events.registerConsumer(
    delegatedApprovalDispatchConsumerFactory({
      delegatedApprovalRequestDAL,
      delegatedApprovalPolicyDAL,
      delegatedApprovalCallbackService,
      approvalRequestDAL,
      projectDAL,
      appConnectionDAL,
      kmsDataKeyService
    })
  );

  const delegatedApprovalService = delegatedApprovalServiceFactory({
    delegatedApprovalPolicyDAL,
    delegatedApprovalRequestDAL,
    approvalPolicyDAL,
    appConnectionDAL,
    appConnectionService,
    licenseService,
    eventEmitter
  });

  const secretAccessApprovalRequestService = secretAccessApprovalRequestServiceFactory({
    secretsPermissionService,
    projectDAL,
    projectEnvDAL,
    userDAL,
    userGroupMembershipDAL,
    approvalRequestDAL,
    approvalRequestStepsDAL,
    approvalRequestStepEligibleApproversDAL,
    approvalRequestApprovalsDAL,
    approvalRequestGrantsDAL,
    additionalPrivilegeDAL,
    secretAccessApprovalPolicyDAL,
    secretAccessApprovalRequestDAL,
    approvalPolicyDAL,
    delegatedApprovalService,
    smtpService,
    inAppNotificationService,
    kmsDataKeyService,
    projectSlackConfigDAL,
    microsoftTeamsService,
    projectMicrosoftTeamsConfigDAL,
    queueService,
    secretAccessApprovalGlobalResource,
    licenseService
  });

  const delegatedApprovalDecisionMaps = delegatedApprovalDecisionMapsFactory({
    secretAccessApprovalGlobalResource,
    secretAccessApprovalRequestService
  });

  const delegatedApprovalDecisionService = delegatedApprovalDecisionServiceFactory({
    delegatedApprovalRequestDAL,
    delegatedApprovalPolicyDAL,
    approvalPolicyDAL,
    approvalRequestDAL,
    appConnectionDAL,
    membershipDAL,
    kmsDataKeyService,
    auditLogService,
    ...delegatedApprovalDecisionMaps
  });
  domains.events.registerConsumer(delegatedApprovalDecisionConsumerFactory({ delegatedApprovalDecisionService }));

  const secretAccessApprovalPolicyService = secretAccessApprovalPolicyServiceFactory({
    secretsPermissionService,
    projectDAL,
    licenseService,
    projectEnvDAL,
    userDAL,
    groupDAL,
    approvalPolicyDAL,
    approvalPolicyStepsDAL,
    approvalPolicyStepApproversDAL,
    approvalPolicyBypassersDAL,
    approvalPolicySecretEnvironmentDAL,
    secretAccessApprovalPolicyDAL,
    approvalRequestDAL,
    approvalRequestStepsDAL,
    approvalRequestStepEligibleApproversDAL,
    approvalRequestGrantsDAL,
    additionalPrivilegeDAL,
    delegatedApprovalService
  });

  const objectStorageService = objectStorageServiceFactory({
    appConnectionDAL,
    kmsDataKeyService,
    instanceConfigService,
    keyStore
  });
  objectStorageService.registerNamespaces([AgentVaultSessionLogsNamespace]);
  // Not awaited: a misconfigured instance bucket is logged, and must not hold up boot. Only pods that serve the API use
  // default storage, so only they check it.
  if (envConfig.isApiRunModeEnabled) {
    void objectStorageService
      .checkDefaultStorage()
      .catch((error) => logger.error(error, "objectStorage: could not check default storage"));
  }

  const agentVaultFreeUsageNoticeService = agentVaultFreeUsageNoticeServiceFactory({
    agentVaultUsageService: domains.agentVault.agentVaultUsageService,
    orgDAL,
    smtpService,
    telemetryService
  });

  const agentVaultSessionLogService = agentVaultSessionLogServiceFactory({
    accessBundlePermissionService,
    agentVaultSessionLogConfigDAL,
    agentVaultSessionDAL,
    agentVaultSessionStatsDAL,
    agentVaultLlmUsageDAL,
    agentVaultProxyDAL,
    appConnectionDAL,
    appConnectionService,
    kmsDataKeyService,
    licenseService,
    keyStore,
    objectStorage: objectStorageService
  });

  const hsmConnectorService = hsmConnectorServiceFactory({
    projectPermissionService,
    orgDAL,
    hsmConnectorDAL,
    kmsDataKeyService,
    gatewayV2Service,
    gatewayPoolService,
    gatewayV2DAL,
    gatewayPoolDAL,
    licenseService
  });

  const caKeySourceService = caKeySourceServiceFactory({
    hsmConnectorService,
    hsmConnectorDAL,
    certificateAuthoritySecretDAL,
    appConnectionDAL,
    appConnectionService,
    kmsDataKeyService,
    instanceConfigService,
    projectDAL,
    licenseService
  });

  const projectCleanupQueue = projectCleanupQueueFactory({
    cronJob,
    queueService,
    projectDAL,
    projectManagementService: domains.projectManagement.projectManagementService,
    userDAL,
    kmsDataKeyService,
    certificateAuthoritySecretDAL,
    caKeySourceService,
    keyStore,
    auditLogService
  });

  const certificateProfileService = certificateProfileServiceFactory({
    projectPermissionService,
    applicationPermissionService,
    certificateProfileDAL,
    certificatePolicyDAL,
    certificatePolicyService,
    apiEnrollmentConfigDAL,
    estEnrollmentConfigDAL,
    acmeEnrollmentConfigDAL,
    scepEnrollmentConfigDAL,
    scepDynamicChallengeDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    certificateAuthorityDAL,
    certificateAuthoritySecretDAL,
    certificateAuthorityCertDAL,
    caKeySourceService,
    externalCertificateAuthorityDAL,
    kmsDataKeyService,
    kmsKeyService,
    resourceMetadataDAL,
    pkiApplicationProfileDAL
  });

  const honeyTokenConfigService = honeyTokenConfigServiceFactory({
    orgPermissionService,
    honeyTokenConfigDAL,
    kmsDataKeyService,
    instanceConfigService,
    licenseService,
    appConnectionDAL,
    appConnectionService
  });

  const honeyTokenService = honeyTokenServiceFactory({
    secretsPermissionService,
    eventEmitter,
    honeyTokenDAL,
    honeyTokenConfigDAL,
    honeyTokenEventDAL,
    licenseService,
    kmsDataKeyService,
    instanceConfigService,
    appConnectionDAL,
    projectDAL,
    folderDAL,
    projectBotService,
    secretDAL: secretV2BridgeDAL,
    secretVersionDAL: secretVersionV2BridgeDAL,
    secretVersionTagDAL: secretVersionTagV2BridgeDAL,
    secretTagDAL,
    folderCommitService,
    resourceMetadataDAL,
    secretQueueService,
    webhookDAL,
    projectEnvDAL,
    appConnectionService,
    telemetryService,
    auditLogService,
    keyStore,
    alertService,
    inAppNotificationService,
    projectMembershipDAL,
    orgDAL,
    userDAL
  });

  const proxiedServiceService = proxiedServiceServiceFactory({
    secretsPermissionService,
    proxiedServiceDAL,
    proxiedServiceCredentialDAL,
    folderDAL,
    secretV2BridgeService,
    licenseService,
    dynamicSecretDAL,
    projectDAL,
    keyStore
  });

  const agentProxyCaService = agentProxyCaServiceFactory({
    orgPermissionService,
    orgAgentProxyConfigDAL,
    kmsDataKeyService,
    licenseService
  });

  const webhookService = webhookServiceFactory({
    projectPermissionService,
    webhookDAL,
    projectEnvDAL,
    projectDAL,
    kmsDataKeyService,
    licenseService
  });

  const secretSyncService = secretSyncServiceFactory({
    secretsPermissionService,
    secretSyncDAL,
    secretImportDAL,
    secretV2BridgeDAL,
    appConnectionDAL,
    appConnectionService,
    kmsDataKeyService,
    instanceConfigService,
    orgDAL,
    folderDAL,
    projectEnvDAL,
    projectDAL,
    projectFolderGrantDAL,
    secretSyncQueue,
    projectBotService,
    keyStore,
    licenseService,
    alertService,
    oidcIssuerService
  });

  const kmipService = kmipServiceFactory({
    orgPermissionService,
    kmsPermissionService,
    kmipClientDAL,
    kmipClientCertificateDAL,
    kmipOrgConfigDAL,
    kmsDataKeyService,
    kmipOrgServerCertificateDAL,
    licenseService
  });

  const kmipOperationService = kmipOperationServiceFactory({
    orgPermissionService,
    kmsKeyService,
    kmipClientDAL
  });

  const secretRotationV2Service = secretRotationV2ServiceFactory({
    secretsPermissionService,
    oidcIssuerService,
    eventEmitter,
    instanceConfigService,
    alertService,
    secretRotationV2DAL,
    appConnectionService,
    folderDAL,
    projectBotService,
    licenseService,
    kmsDataKeyService,
    auditLogService,
    secretV2BridgeDAL,
    secretTagDAL,
    folderCommitService,
    secretVersionTagV2BridgeDAL,
    secretVersionV2BridgeDAL,
    keyStore,
    resourceMetadataDAL,
    secretQueueService,
    queueService,
    appConnectionDAL,
    gatewayV2Service,
    gatewayPoolService,
    telemetryService,
    secretValidationRuleService
  });

  const secretReadActivityQueue = secretReadActivityQueueServiceFactory({
    secretReadActivityDAL,
    folderDAL,
    projectEnvDAL,
    secretImportDAL,
    secretV2BridgeDAL,
    keyStore,
    cronJob
  });

  const secretReadActivityService = secretReadActivityServiceFactory({
    secretsPermissionService,
    licenseService,
    secretReadActivityDAL,
    secretReadActivityQueue,
    folderDAL,
    projectDAL,
    projectEnvDAL,
    secretImportDAL,
    secretV2BridgeDAL,
    userDAL,
    identityDAL,
    identityMetadataDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL,
    kmsDataKeyService,
    keyStore
  });

  const insightsService = insightsServiceFactory({
    orgPermissionService,
    secretsPermissionService,
    licenseService,
    auditLogDAL,
    clickhouseAuditLogDAL,
    secretRotationV2DAL,
    reminderDAL,
    folderDAL,
    secretV2BridgeDAL,
    dynamicSecretDAL,
    honeyTokenDAL,
    projectBotService,
    projectDAL,
    userDAL,
    kmsDataKeyService,
    keyStore,
    orgDAL,
    identityOrgMembershipDAL,
    dynamicSecretLeaseDAL,
    insightsDAL
  });

  const auditReportDAL = auditReportDALFactory(db);
  const auditReportService = auditReportServiceFactory({
    orgPermissionService,
    secretsPermissionService,
    actorContextService,
    licenseService,
    auditReportDAL,
    projectDAL,
    projectBotService,
    userDAL,
    orgDAL,
    queueService
  });
  // Registers the BullMQ worker that generates the CSVs and emails them.
  auditReportQueueServiceFactory({
    queueService,
    auditReportDAL,
    projectDAL,
    orgDAL,
    smtpService,
    secretV2BridgeDAL,
    folderDAL,
    secretRotationV2DAL,
    reminderDAL,
    auditLogDAL,
    clickhouseAuditLogDAL,
    secretValidationRuleDAL,
    kmsDataKeyService,
    insightsDAL,
    dynamicSecretLeaseDAL,
    identityOrgMembershipDAL
  });

  const pkiSyncQueue = pkiSyncQueueFactory({
    queueService,
    instanceConfigService,
    kmsDataKeyService,
    kmsKeyService,
    appConnectionDAL,
    keyStore,
    pkiSyncDAL,
    auditLogService,
    inAppNotificationService,
    pkiApplicationDAL,
    projectDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateSyncDAL,
    gatewayV2Service,
    gatewayPoolService,
    telemetryService,
    oidcIssuerService
  });

  const pkiSyncCleanup = pkiSyncCleanupQueueServiceFactory({
    cronJob,
    pkiSyncDAL,
    pkiSyncQueue
  });

  const certificateCleanupQueue = certificateCleanupQueueFactory({
    db,
    cronJob,
    certificateCleanupConfigDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    certificateRequestDAL,
    pkiCollectionItemDAL,
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    usageMeteringService,
    auditLogService,
    telemetryService
  });

  const pkiSyncHealthCheckQueue = pkiSyncHealthCheckQueueFactory({
    cronJob,
    queueService,
    pkiSyncDAL,
    keyStore,
    appConnectionDAL,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateSyncDAL,
    auditLogService,
    inAppNotificationService,
    pkiApplicationDAL,
    gatewayV2Service,
    gatewayPoolService
  });

  const internalCaFns = InternalCertificateAuthorityFns({
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateAuthorityCrossSignedCertDAL,
    certificateAuthoritySecretDAL,
    certificateAuthorityCrlDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    pkiSyncDAL,
    pkiSyncQueue
  });

  const certificateAuthorityQueue = certificateAuthorityQueueFactory({
    oidcIssuerService,
    instanceConfigService,
    certificateAuthorityCrlDAL,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateAuthoritySecretDAL,
    certificateDAL,
    kmsDataKeyService,
    kmsKeyService,
    queueService,
    cronJob,
    pkiSubscriberDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    externalCertificateAuthorityDAL,
    keyStore,
    appConnectionDAL,
    appConnectionService,
    pkiSyncDAL,
    pkiSyncQueue,
    caKeySourceService,
    gatewayV2Service,
    gatewayPoolService,
    auditLogService
  });

  const certificateAuthorityOcspService = certificateAuthorityOcspServiceFactory({
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateAuthoritySecretDAL,
    certificateDAL,
    kmsDataKeyService,
    kmsKeyService,
    caKeySourceService,
    keyStore
  });

  const certificateAuthorityCrlService = certificateAuthorityCrlServiceFactory({
    projectPermissionService,
    certificateAuthorityDAL,
    certificateAuthorityCrlDAL,
    certificateAuthorityCertDAL,
    certificateAuthoritySecretDAL,
    certificateDAL,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    licenseService,
    caKeySourceService,
    keyStore,
    auditLogService
  });

  const internalCertificateAuthorityService = internalCertificateAuthorityServiceFactory({
    certManagerCaAlertDAL,
    alertService,
    projectPermissionService,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateAuthorityCrossSignedCertDAL,
    certificateAuthoritySecretDAL,
    certificateAuthorityCrlDAL,
    certificateTemplateDAL,
    certificateProfileDAL,
    certificateAuthorityQueue,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    pkiCollectionDAL,
    pkiCollectionItemDAL,
    projectDAL,
    internalCertificateAuthorityDAL,
    kmsDataKeyService,
    kmsKeyService,
    licenseService,
    caSigningConfigDAL,
    usageMeteringService,
    caKeySourceService,
    keyStore,
    auditLogService
  });

  const certificateAuthorityCrossSignedCertService = certificateAuthorityCrossSignedCertServiceFactory({
    projectPermissionService,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateAuthorityCrossSignedCertDAL,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    licenseService
  });

  const caAutoRenewalQueue = caAutoRenewalQueueFactory({
    queueService,
    cronJob,
    internalCertificateAuthorityDAL,
    caSigningConfigDAL,
    internalCertificateAuthorityService,
    appConnectionDAL,
    kmsDataKeyService,
    gatewayV2Service,
    gatewayPoolService
  });

  const caSigningConfigService = caSigningConfigServiceFactory({
    projectPermissionService,
    caSigningConfigDAL,
    certificateAuthorityDAL,
    internalCertificateAuthorityDAL,
    projectDAL,
    licenseService,
    appConnectionService,
    caAutoRenewalQueue
  });

  const pamAccessApprovalResource = pamAccessApprovalResourceFactory({
    eventBusService,
    projectPermissionService,
    pamPermissionService,
    pamFolderNotificationConfigDAL,
    approvalPolicyDAL,
    userGroupMembershipDAL,
    approvalRequestDAL,
    approvalRequestGrantsDAL,
    pamAccountDAL,
    pamAccountTemplateDAL,
    pamFolderDAL,
    pamSessionDAL,
    membershipDAL,
    membershipRoleDAL,
    userDAL,
    gatewayV2Service,
    kmsDataKeyService,
    licenseService,
    pamDeviceVerificationDAL
  });

  const approvalResources: TApprovalResourceRegistry = {
    [ApprovalPolicyType.PamAccess]: pamAccessApprovalResource as TApprovalResourceRegistry[ApprovalPolicyType],
    [ApprovalPolicyType.CertCodeSigning]: codeSigningApprovalResourceFactory({
      approvalPolicyDAL,
      approvalRequestGrantsDAL
    }) as TApprovalResourceRegistry[ApprovalPolicyType]
  };

  const auditLogAiFilterService = auditLogAiFilterServiceFactory({
    aiService,
    orgPermissionService,
    projectPermissionService,
    projectEnvDAL,
    membershipUserDAL,
    membershipIdentityService
  });

  const approvalPolicyService = approvalPolicyServiceFactory({
    orgPermissionService,
    projectPermissionService,
    applicationPermissionService,
    approvalPolicyDAL,
    approvalPolicyStepsDAL,
    approvalPolicyStepApproversDAL,
    approvalPolicyBypassersDAL,
    licenseService,
    projectMembershipDAL,
    membershipDAL,
    pkiApplicationDAL,
    approvalRequestDAL,
    approvalRequestStepsDAL,
    approvalRequestStepEligibleApproversDAL,
    approvalRequestApprovalsDAL,
    userGroupMembershipDAL,
    inAppNotificationService,
    approvalRequestGrantsDAL,
    smtpService,
    userDAL,
    groupDAL,
    slackIntegrationDAL,
    kmsDataKeyService,
    slackDirectMessageStores: { approvalRequestSlackMessageDAL, orgDAL },
    orgDAL,
    eventEmitter,
    autoApprovalService,
    resources: approvalResources
  });
  const approvalSlackInteractionService = approvalSlackInteractionServiceFactory({
    instanceConfigService,
    approvalRequestSlackMessageDAL,
    approvalRequestDAL,
    slackIntegrationDAL,
    kmsDataKeyService,
    userDAL,
    orgDAL,
    blocklistService: domains.blocklist.blocklistService,
    actorContextService,
    approvalPolicyService,
    auditLogService,
    resources: approvalResources
  });

  const certificateAuthorityService = certificateAuthorityServiceFactory({
    certManagerCaAlertDAL,
    alertService,
    projectPermissionService,
    oidcIssuerService,
    instanceConfigService,
    pkiApplicationDAL,
    certificateAuthorityDAL,
    appConnectionDAL,
    appConnectionService,
    externalCertificateAuthorityDAL,
    internalCertificateAuthorityService,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    pkiSubscriberDAL,
    projectDAL,
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    certificateProfileDAL,
    certificateRequestDAL,
    resourceMetadataDAL,
    gatewayV2Service,
    gatewayPoolService,
    licenseService,
    usageMeteringService,
    caKeySourceService,
    certificateAuthoritySecretDAL,
    telemetryService,
    keyStore,
    queueService,
    pkiAlertV2Queue,
    certificateAlertEventEmitter,
    auditLogService,
    approvalRequestDAL,
    approvalPolicyDAL,
    approvalPolicyService,
    pkiApplicationProfileDAL,
    apiEnrollmentConfigDAL
  });

  const certificateEstService = certificateEstServiceFactory({
    internalCertificateAuthorityService,
    certificateTemplateService,
    certificateTemplateDAL,
    certificateAuthorityCertDAL,
    certificateAuthorityDAL,
    kmsDataKeyService,
    kmsKeyService,
    licenseService
  });

  const certManagerExportService = certManagerExportServiceFactory({
    orgPermissionService,
    certificateAuthorityDAL,
    internalCertificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateAuthoritySecretDAL,
    certificateAuthorityCrlDAL,
    certificatePolicyDAL,
    certificateProfileDAL,
    projectDAL,
    orgDAL,
    kmsDataKeyService,
    kmsKeyService
  });

  const pkiSubscriberQueue = pkiSubscriberQueueServiceFactory({
    queueService,
    cronJob,
    pkiSubscriberDAL,
    projectDAL,
    certificateAuthorityDAL,
    certificateAuthorityQueue,
    certificateDAL,
    auditLogService,
    internalCaFns,
    telemetryService
  });

  const digicertCaFns = DigiCertCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    certificateSyncDAL,
    pkiSyncDAL,
    resourceMetadataDAL,
    keyStore,
    kmsDataKeyService,
    kmsKeyService,
    instanceConfigService,
    oidcIssuerService,
    gatewayV2Service,
    gatewayPoolService
  });

  // DAILY
  const dailyResourceCleanUp = dailyResourceCleanUpQueueServiceFactory({
    scimService,
    auditLogDAL,
    auditLogService,
    cronJob,
    secretVersionDAL,
    secretFolderVersionDAL: folderVersionDAL,
    identityAccessTokenDAL,
    identityAccessTokenRevocationDAL,
    secretSharingDAL,
    secretVersionV2DAL: secretVersionV2BridgeDAL,
    identityUniversalAuthClientSecretDAL: identityUaClientSecretDAL,
    serviceTokenService,
    orgService,
    inAppNotificationService,
    keyValueStoreDAL,
    approvalPolicyService,
    approvalRequestGrantsDAL,
    certificateRequestDAL,
    scepTransactionDAL,
    pamDeviceVerificationDAL,
    honeyTokenCleanupQueue,
    agentVaultSessionInlineServiceDAL,
    agentVaultSessionInlineSkillDAL
  });

  const certificateService = certificateServiceFactory({
    projectPermissionService,
    applicationPermissionService,
    certManagerService,
    keyStore,
    certificateDAL,
    certificateRequestDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateAuthorityCrlDAL,
    certificateAuthoritySecretDAL,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    pkiCollectionDAL,
    pkiCollectionItemDAL,
    certificateSyncDAL,
    auditLogService,
    pkiSyncDAL,
    pkiSyncQueue,
    certificateAuthorityService,
    resourceMetadataDAL,
    pkiAlertV2Queue,
    certificateAlertEventEmitter,
    pkiApplicationDAL,
    certificateProfileDAL,
    pkiApplicationProfileDAL,
    apiEnrollmentConfigDAL,
    digicertFns: digicertCaFns,
    certificatePolicyService,
    licenseService,
    usageMeteringService,
    caKeySourceService,
    internalCertificateAuthorityDAL,
    signerDAL,
    userDAL,
    identityDAL,
    actorContextService,
    orgDAL,
    approvalPolicyService,
    approvalPolicyDAL,
    approvalRequestDAL,
    telemetryService
  });

  const godaddyCaFns = GoDaddyCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService
  });

  const zerosslCaFns = ZeroSslCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    instanceConfigService,
    oidcIssuerService,
    gatewayV2Service,
    gatewayPoolService,
    keyStore,
    queueService
  });

  const certificateRequestService = certificateRequestServiceFactory({
    projectPermissionService,
    applicationPermissionService,
    certificateRequestDAL,
    certificateDAL,
    pkiApplicationDAL,
    certificateService,
    resourceMetadataDAL,
    queueService,
    userDAL,
    identityDAL,
    certificateProfileDAL,
    certificateAuthorityDAL,
    auditLogService,
    digicertFns: digicertCaFns,
    zerosslFns: zerosslCaFns,
    approvalRequestDAL,
    approvalPolicyDAL,
    approvalPolicyService
  });

  const certificateIssuanceQueue = certificateIssuanceQueueFactory({
    oidcIssuerService,
    instanceConfigService,
    certificateAuthorityDAL,
    appConnectionDAL,
    appConnectionService,
    externalCertificateAuthorityDAL,
    certificateDAL,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    certificateBodyDAL,
    certificateSecretDAL,
    queueService,
    pkiSubscriberDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    certificateSyncDAL,
    certificateProfileDAL,
    certificateRequestService,
    certificateRequestDAL,
    resourceMetadataDAL,
    pkiAlertV2Queue,
    certificateAlertEventEmitter,
    pkiApplicationProfileDAL,
    apiEnrollmentConfigDAL,
    gatewayV2Service,
    gatewayPoolService,
    telemetryService,
    keyStore
  });

  const certificateApprovalService = certificateApprovalServiceFactory({
    licenseService,
    certManagerService,
    keyStore,
    certificateRequestDAL,
    certificateProfileDAL,
    certificateAuthorityDAL,
    internalCaService: internalCertificateAuthorityService,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    projectDAL,
    certificatePolicyService,
    certificateIssuanceQueue,
    resourceMetadataDAL,
    pkiApplicationProfileDAL,
    apiEnrollmentConfigDAL,
    pkiSyncQueue,
    pkiSyncDAL,
    certificateSyncDAL,
    pkiAlertV2Queue,
    certificateAlertEventEmitter,
    enrollmentPreSignHooks: {
      [EnrollmentType.MICROSOFT_AUTOENROLLMENT]: (certificateRequest) =>
        checkMicrosoftAutoenrollmentRequestBeforeSigning(certificateRequest, {
          pkiApplicationProfileDAL,
          microsoftAutoenrollmentEnrollmentConfigDAL,
          resourceMetadataDAL,
          certificateDAL,
          appConnectionDAL,
          kmsDataKeyService,
          gatewayV2Service,
          gatewayPoolService
        })
    }
  });

  const pkiApplicationEnrollmentService = pkiApplicationEnrollmentServiceFactory({
    applicationPermissionService,
    pkiApplicationDAL,
    pkiApplicationProfileDAL,
    apiEnrollmentConfigDAL,
    estEnrollmentConfigDAL,
    acmeEnrollmentConfigDAL,
    scepEnrollmentConfigDAL,
    microsoftAutoenrollmentEnrollmentConfigDAL,
    appConnectionService,
    appConnectionDAL,
    gatewayV2Service,
    gatewayPoolService,
    licenseService,
    approvalPolicyService,
    certificateProfileDAL,
    certificatePolicyDAL,
    certificatePolicyService,
    certificateAuthorityDAL,
    certificateAuthoritySecretDAL,
    certificateAuthorityCertDAL,
    caKeySourceService,
    kmsDataKeyService,
    kmsKeyService,
    keyStore
  });

  const pamDevicePostureService = pamDevicePostureServiceFactory({
    pamDeviceVerificationDAL,
    pamAccountDAL,
    pamPermissionService,
    projectPermissionService,
    approvalPolicyService,
    appConnectionDAL,
    kmsDataKeyService
  });

  const pamAccessRequestService = pamAccessRequestServiceFactory({
    projectPermissionService,
    pamPermissionService,
    approvalPolicyDAL,
    approvalRequestDAL,
    pamAccountDAL,
    pamFolderDAL,
    userDAL,
    identityDAL,
    pamFolderNotificationConfigDAL,
    workflowIntegrationDAL,
    approvalPolicyService,
    pamAccessApprovalResource,
    slackIntegrationDAL,
    kmsDataKeyService,
    slackService,
    userGroupMembershipDAL
  });

  const pamFolderService = pamFolderServiceFactory({
    orgPermissionService,
    projectPermissionService,
    pamPermissionService,
    pamFolderDAL,
    membershipDAL,
    membershipRoleDAL,
    pamAccessRequestService,
    userDAL,
    userGroupMembershipDAL,
    inAppNotificationService,
    smtpService,
    alertService,
    licenseService
  });

  const pamDiscoverySourceDAL = pamDiscoverySourceDALFactory(db);

  const pamAccountService = pamAccountServiceFactory({
    eventBusService,
    pamDevicePostureService,
    orgPermissionService,
    projectPermissionService,
    pamPermissionService,
    instanceConfigService,
    pamAccountDAL,
    pamFolderDAL,
    gatewayPoolMembershipDAL,
    pamAccountTemplateDAL,
    membershipDAL,
    membershipRoleDAL,
    pamSessionDAL,
    pamDiscoverySourceDAL,
    userDAL,
    orgDAL,
    mfaSessionService,
    userService,
    kmsDataKeyService,
    gatewayV2DAL,
    gatewayV2Service,
    gatewayPoolService,
    appConnectionDAL,
    pamAccessRequestService,
    licenseService
  });

  const pamDiscoverySourceRunDAL = pamDiscoverySourceRunDALFactory(db);
  const pamDiscoveredAccountDAL = pamDiscoveredAccountDALFactory(db);
  const pamAccountDependencyDAL = pamAccountDependencyDALFactory(db);

  const pamAccountRotationService = pamAccountRotationServiceFactory({
    projectPermissionService,
    pamPermissionService,
    pamAccountDAL,
    kmsDataKeyService,
    keyStore,
    gatewayV2Service,
    gatewayPoolService,
    pamAccountDependencyDAL,
    pamDiscoverySourceDAL,
    projectDAL
  });

  const pamDiscoveryService = pamDiscoverySourceServiceFactory({
    projectPermissionService,
    pamPermissionService,
    orgPermissionService,
    orgDAL,
    pamDiscoverySourceDAL,
    pamDiscoverySourceRunDAL,
    pamDiscoveredAccountDAL,
    pamAccountDependencyDAL,
    pamAccountDAL,
    pamFolderDAL,
    projectDAL,
    pamAccountService,
    pamAccountRotationService,
    kmsDataKeyService,
    gatewayV2DAL,
    gatewayV2Service,
    gatewayPoolService,
    queueService,
    cronJob,
    auditLogService,
    licenseService
  });

  const pamAccountHeartbeatService = pamAccountHeartbeatServiceFactory({
    pamPermissionService,
    pamAccountDAL,
    gatewayV2Service,
    gatewayPoolService,
    kmsDataKeyService,
    instanceConfigService,
    projectDAL
  });

  const pamSessionService = pamSessionServiceFactory({
    pamDevicePostureService,
    projectPermissionService,
    pamPermissionService,
    pamSessionDAL,
    pamAccountDAL,
    pamFolderDAL,
    membershipDAL,
    kmsDataKeyService,
    instanceConfigService,
    gatewayV2Service,
    gatewayV2DAL,
    gatewayPoolService,
    userDAL,
    pamSessionExpirationService,
    pamAccessRequestService,
    mfaSessionService,
    userService,
    orgDAL,
    telemetryService,
    licenseService,
    pamSessionEventChunkDAL,
    keyStore,
    eventBusService
  });

  const pamSessionChunkService = pamSessionChunkServiceFactory({
    projectPermissionService,
    pamPermissionService,
    instanceConfigService,
    pamSessionDAL,
    pamSessionEventChunkDAL,
    pamAccountDAL,
    kmsDataKeyService,
    appConnectionDAL,
    keyStore,
    gatewayV2Service,
    auditLogService,
    eventBusService
  });

  const pamSessionActivityService = pamSessionActivityServiceFactory({
    queueService,
    auditLogStreamDAL,
    auditLogStreamOutboxService,
    pamSessionDAL,
    pamSessionChunkService
  });

  const pamWebAccessService = pamWebAccessServiceFactory({
    pamDevicePostureService,
    pamPermissionService,
    pamAccountDAL,
    pamAccessRequestService,
    auditLogService,
    tokenService,
    pamSessionDAL,
    gatewayV2Service,
    gatewayV2DAL,
    gatewayPoolService,
    kmsDataKeyService,
    userDAL,
    mfaSessionService,
    userService,
    orgDAL,
    membershipDAL,
    telemetryService,
    licenseService,
    pamSessionEventChunkDAL,
    keyStore,
    eventBusService
  });

  const certificateV3Service = certificateV3ServiceFactory({
    projectPermissionService,
    applicationPermissionService,
    caKeySourceService,
    certManagerService,
    pkiApplicationDAL,
    keyStore,
    certificateDAL,
    certificateSecretDAL,
    certificateAuthorityDAL,
    certificateProfileDAL,
    certificatePolicyService,
    acmeAccountDAL,
    internalCaService: internalCertificateAuthorityService,
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    kmsDataKeyService,
    kmsKeyService,
    projectDAL,
    certificateBodyDAL,
    certificateIssuanceQueue,
    certificateRequestService,
    approvalPolicyDAL,
    certificateRequestDAL,
    userDAL,
    identityDAL,
    approvalPolicyService,
    resourceMetadataDAL,
    pkiAlertV2Queue,
    certificateAlertEventEmitter,
    pkiApplicationProfileDAL,
    apiEnrollmentConfigDAL,
    licenseService,
    telemetryService,
    auditLogService
  });

  approvalResources[ApprovalPolicyType.CertRequest] = certRequestApprovalResourceFactory({
    approvalPolicyDAL,
    approvalPolicyService,
    auditLogService,
    certificateApprovalService,
    certificateRequestDAL,
    certificateRequestService,
    certificateRenewalService: certificateV3Service,
    telemetryService,
    membershipDAL,
    membershipRoleDAL,
    userGroupMembershipDAL
  }) as TApprovalResourceRegistry[ApprovalPolicyType];

  approvalResources[ApprovalPolicyType.CertRevocation] = certRevocationApprovalResourceFactory({
    approvalPolicyDAL,
    certificateService,
    membershipDAL,
    membershipRoleDAL,
    userGroupMembershipDAL,
    orgDAL,
    userDAL,
    groupDAL
  }) as TApprovalResourceRegistry[ApprovalPolicyType];

  approvalResources[ApprovalPolicyType.CertDeletion] = certDeletionApprovalResourceFactory({
    approvalPolicyDAL,
    certificateService,
    membershipDAL,
    membershipRoleDAL,
    userGroupMembershipDAL,
    orgDAL,
    userDAL,
    groupDAL
  }) as TApprovalResourceRegistry[ApprovalPolicyType];

  const certificateV3Queue = certificateV3QueueServiceFactory({
    cronJob,
    certificateDAL,
    certificateV3Service,
    auditLogService
  });

  const digicertCaQueue = digicertCertificateAuthorityQueueServiceFactory({
    cronJob,
    certificateRequestDAL,
    certificateRequestService,
    certificateAuthorityDAL,
    appConnectionDAL,
    kmsDataKeyService,
    digicertFns: digicertCaFns,
    projectDAL,
    telemetryService,
    pkiAlertV2Queue,
    certificateAlertEventEmitter,
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue
  });

  const scepIntuneRevocationSyncQueue = scepIntuneRevocationSyncQueueFactory({
    cronJob,
    scepEnrollmentConfigDAL,
    appConnectionDAL,
    kmsDataKeyService,
    kmsKeyService,
    certificateDAL,
    certificateBodyDAL,
    certificateAuthorityCertDAL,
    certificateService,
    auditLogService
  });

  const godaddyCaQueue = godaddyCertificateAuthorityQueueServiceFactory({
    cronJob,
    certificateRequestDAL,
    certificateRequestService,
    certificateAuthorityDAL,
    appConnectionDAL,
    kmsDataKeyService,
    resourceMetadataDAL,
    godaddyFns: godaddyCaFns,
    projectDAL,
    telemetryService,
    pkiAlertV2Queue,
    certificateAlertEventEmitter
  });

  const zerosslCaQueue = zeroSslCertificateAuthorityQueueServiceFactory({
    cronJob,
    queueService,
    certificateRequestDAL,
    certificateRequestService,
    approvedRenewalAuditDeps: {
      auditLogService,
      approvalRequestDAL,
      approvalPolicyDAL,
      certificateDAL,
      certificateProfileDAL,
      pkiApplicationDAL
    },
    certificateAuthorityDAL,
    appConnectionDAL,
    kmsDataKeyService,
    resourceMetadataDAL,
    zerosslFns: zerosslCaFns,
    projectDAL,
    telemetryService,
    pkiAlertV2Queue,
    certificateAlertEventEmitter,
    asyncIssuedCertificateDeps: {
      certificateDAL,
      certificateProfileDAL,
      pkiApplicationProfileDAL,
      apiEnrollmentConfigDAL,
      certificateSyncDAL,
      pkiSyncDAL,
      pkiSyncQueue
    }
  });

  const certificateEstV3Service = certificateEstV3ServiceFactory({
    certificateV3Service,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateDAL,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    licenseService,
    certificateProfileDAL,
    estEnrollmentConfigDAL,
    certificatePolicyDAL,
    pkiApplicationProfileDAL,
    pkiApplicationDAL,
    auditLogService
  });

  const pkiScepService = pkiScepServiceFactory({
    projectPermissionService,
    applicationPermissionService,
    keyStore,
    pkiApplicationDAL,
    certManagerService,
    certificateV3Service,
    certificateProfileDAL,
    scepEnrollmentConfigDAL,
    scepDynamicChallengeDAL,
    scepTransactionDAL,
    certificateDAL,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateRequestDAL,
    certificateBodyDAL,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    appConnectionDAL,
    licenseService,
    certificatePolicyDAL,
    certificatePolicyService,
    certificateRequestService,
    certificateIssuanceQueue,
    auditLogService,
    pkiApplicationProfileDAL,
    approvalPolicyService,
    approvalPolicyDAL
  });

  const microsoftAutoenrollmentService = microsoftAutoenrollmentServiceFactory({
    pkiApplicationProfileDAL,
    pkiApplicationDAL,
    microsoftAutoenrollmentEnrollmentConfigDAL,
    microsoftAutoenrollmentRequestDAL,
    certificateProfileDAL,
    certificatePolicyDAL,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateDAL,
    certificateRequestDAL,
    certificateBodyDAL,
    resourceMetadataDAL,
    certificateV3Service,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    appConnectionDAL,
    gatewayV2Service,
    gatewayPoolService,
    keyStore,
    channelBindingCache: channelBindingCacheFactory({ keyStore }),
    auditLogService
  });

  const acmeChallengeService = pkiAcmeChallengeServiceFactory({
    acmeChallengeDAL,
    auditLogService
  });

  const pkiAcmeQueueService = await pkiAcmeQueueServiceFactory({
    queueService,
    acmeChallengeService
  });

  const pkiAcmeService = pkiAcmeServiceFactory({
    projectDAL,
    licenseService,
    certManagerService,
    certificateAuthorityDAL,
    certificateProfileDAL,
    certificateBodyDAL,
    certificateDAL,
    certificatePolicyDAL,
    acmeAccountDAL,
    acmeOrderDAL,
    acmeAuthDAL,
    acmeOrderAuthDAL,
    acmeChallengeDAL,
    keyStore,
    kmsDataKeyService,
    kmsKeyService,
    certificateV3Service,
    caKeySourceService,
    certificatePolicyService,
    certificateRequestService,
    certificateIssuanceQueue,
    acmeChallengeService,
    pkiAcmeQueueService,
    auditLogService,
    approvalPolicyDAL,
    approvalPolicyService,
    certificateRequestDAL,
    pkiApplicationProfileDAL,
    pkiApplicationDAL,
    acmeEnrollmentConfigDAL
  });

  const pkiSubscriberService = pkiSubscriberServiceFactory({
    projectPermissionService,
    pkiSubscriberDAL,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateAuthorityCrossSignedCertDAL,
    certificateAuthoritySecretDAL,
    certificateAuthorityCrlDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    certificateAuthorityQueue,
    internalCaFns,
    pkiSyncDAL,
    pkiSyncQueue
  });

  const pkiSyncService = pkiSyncServiceFactory({
    projectPermissionService,
    applicationPermissionService,
    pkiSyncDAL,
    certificateDAL,
    certificateSyncDAL,
    pkiSubscriberDAL,
    appConnectionService,
    licenseService,
    keyStore,
    pkiSyncQueue,
    pkiSyncHealthCheckQueue,
    auditLogService,
    kmsDataKeyService,
    pkiApplicationProfileDAL,
    pkiApplicationDAL
  });

  const pkiDiscoveryQueue = pkiDiscoveryQueueFactory({
    pkiDiscoveryConfigDAL,
    pkiDiscoveryScanHistoryDAL,
    pkiCertificateInstallationDAL,
    pkiDiscoveryInstallationDAL,
    pkiCertificateInstallationCertDAL,
    certificateDAL,
    certificateBodyDAL,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    appConnectionDAL,
    queueService,
    cronJob,
    gatewayV2Service,
    gatewayV2DAL,
    gatewayPoolService,
    telemetryService,
    keyStore,
    auditLogService
  });

  const pkiDiscoveryService = pkiDiscoveryServiceFactory({
    projectPermissionService,
    orgPermissionService,
    orgDAL,
    pkiDiscoveryConfigDAL,
    pkiDiscoveryScanHistoryDAL,
    licenseService,
    gatewayV2DAL,
    gatewayPoolDAL,
    gatewayPoolService,
    appConnectionService,
    appConnectionDAL,
    queuePkiDiscoveryScan: pkiDiscoveryQueue.queuePkiDiscoveryScan
  });

  const pkiInstallationService = pkiInstallationServiceFactory({
    projectPermissionService,
    pkiCertificateInstallationDAL,
    kmsDataKeyService,
    appConnectionDAL,
    queueInstallationRescan: pkiDiscoveryQueue.queueInstallationRescan
  });

  const signerIssuanceService = signerIssuanceServiceFactory({
    signerIssuanceJobDAL,
    signerDAL,
    certificateAuthorityDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    certificateIssuanceQueue,
    cronJob,
    hsmConnectorService,
    certificateDAL,
    certificateService,
    projectDAL
  });

  const signerService = signerServiceFactory({
    projectPermissionService,
    signerPermissionService,
    signerDAL,
    signerRevocationDAL,
    signingOperationDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    certificateAuthorityDAL,
    certificateService,
    signerIssuanceService,
    internalCertificateAuthorityService,
    digicertFns: digicertCaFns,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    approvalPolicyDAL,
    approvalPolicyStepsDAL,
    approvalPolicyStepApproversDAL,
    approvalRequestDAL,
    approvalRequestGrantsDAL,
    membershipDAL,
    membershipRoleDAL,
    hsmConnectorService,
    licenseService,
    orgDAL,
    keyStore,
    userGroupMembershipDAL,
    inAppNotificationService,
    userDAL,
    identityDAL,
    auditLogService
  });

  const digicertRevocationSyncQueue = digicertRevocationSyncQueueFactory({
    cronJob,
    certificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    appConnectionDAL,
    kmsDataKeyService,
    kmsKeyService,
    auditLogService,
    pkiAlertV2Queue,
    certificateAlertEventEmitter,
    signerService
  });

  const signerAutoRenewalQueue = signerAutoRenewalQueueFactory({
    queueService,
    cronJob,
    signerDAL,
    signerService
  });

  const signerPolicyService = signerPolicyServiceFactory({
    signerPermissionService,
    signerDAL,
    approvalPolicyDAL,
    approvalPolicyStepsDAL,
    approvalPolicyStepApproversDAL,
    approvalRequestDAL,
    signerRequestDAL,
    approvalRequestStepsDAL,
    approvalRequestStepEligibleApproversDAL,
    approvalRequestGrantsDAL,
    membershipDAL,
    membershipRoleDAL,
    userGroupMembershipDAL,
    identityGroupMembershipDAL,
    userDAL,
    identityDAL,
    inAppNotificationService,
    smtpService,
    orgDAL,
    slackIntegrationDAL,
    kmsDataKeyService,
    approvalResources
  });

  const pkiTemplateService = pkiTemplatesServiceFactory({
    projectPermissionService,
    pkiTemplatesDAL,
    certificateAuthorityDAL,
    certificateAuthorityCertDAL,
    certificateAuthorityCrossSignedCertDAL,
    certificateAuthoritySecretDAL,
    certificateAuthorityCrlDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    internalCaFns
  });

  await secretRotationV2QueueServiceFactory({
    secretRotationV2Service,
    secretRotationV2DAL,
    queueService,
    cronJob,
    projectDAL,
    projectMembershipDAL,
    orgDAL,
    userDAL,
    inAppNotificationService
  });

  await appConnectionCredentialRotationQueueFactory({
    queueService,
    cronJob,
    appConnectionCredentialRotationDAL,
    appConnectionCredentialRotationService,
    smtpService,
    inAppNotificationService,
    projectMembershipDAL,
    projectDAL,
    orgDAL
  });

  await pamAccountRotationQueueServiceFactory({
    queueService,
    cronJob,
    auditLogService,
    pamAccountDAL,
    pamAccountRotationService
  });

  await pamAccountHeartbeatQueueServiceFactory({
    queueService,
    cronJob,
    auditLogService,
    pamAccountDAL,
    pamAccountHeartbeatService
  });

  const secretScanningV2Queue = secretScanningV2QueueServiceFactory({
    auditLogService,
    secretScanningV2DAL,
    queueService,
    cronJob,
    projectDAL,
    projectMembershipDAL,
    smtpService,
    kmsDataKeyService,
    instanceConfigService,
    keyStore,
    appConnectionDAL,
    inAppNotificationService,
    telemetryService,
    eventEmitter
  });

  const secretScanningV2ProjectResolver = secretScanningV2ProjectResolverFactory({
    db,
    projectDAL,
    membershipDAL,
    membershipRoleDAL
  });

  const secretScanningV2InstanceService = secretScanningV2InstanceServiceFactory({
    orgPermissionService,
    projectDAL,
    secretScanningV2ProjectResolver
  });

  const secretScanningV2Service = secretScanningV2ServiceFactory({
    projectPermissionService,
    appConnectionService,
    licenseService,
    secretScanningV2DAL,
    secretScanningV2Queue,
    kmsDataKeyService,
    instanceConfigService,
    appConnectionDAL,
    keyStore,
    projectDAL,
    alertService
  });

  const migrationService = externalMigrationServiceFactory({
    orgPermissionService,
    secretsPermissionService,
    externalMigrationQueue,
    userDAL,
    gatewayV2DAL,
    appConnectionService,
    secretService,
    auditLogService,
    gatewayV2Service,
    gatewayPoolService,
    folderService,
    folderDAL,
    projectEnvDAL,
    licenseService
  });

  server.addHook("onClose", async () => domains.kmsCoreEe.stop());

  server.decorate("cookieSigningKey", appCfg.COOKIE_SECRET_SIGN_KEY || kmsRootKeyService.getCookieSigningKey());
  await server.register<FastifyCookieOptions>(cookie, { secret: server.cookieSigningKey });

  // Register all cron jobs (synchronous registrations) before starting the scheduler
  telemetryQueue.startTelemetryCheck();
  telemetryQueue.startAggregatedEventsJob();
  telemetryQueue.startPkiOrgUsageJob();
  telemetryQueue.startPamOrgUsageJob();
  telemetryQueue.startGatewayOrgUsageJob();
  updateCheckService.init();
  dailyResourceCleanUp.init();
  projectEnvQueue.init();
  projectCleanupQueue.init();
  honeyTokenCleanupQueue.init();
  healthAlert.init();
  secretReadActivityQueue.init();
  alertQueue.init();
  domains.events.start();
  orgAccessSweepQueue.init();
  auditLogStreamOutboxQueue.init();
  pkiSyncCleanup.init();
  pkiSyncHealthCheckQueue.init();
  pamDiscoveryService.init();
  pkiDiscoveryQueue.startPkiDiscoveryScanQueue();
  dailyReminderQueueService.startDailyRemindersJob();
  secretSyncQueue.startDailySecretSyncRetryJob();
  dailyExpiringPkiItemAlert.startSendingAlerts();
  certificateAuthorityQueue.startCaCrlRebuildJob();
  pkiSubscriberQueue.startDailyAutoRenewalJob();
  pkiAlertV2Queue.init();
  integrationDeprecationQueue.init();
  legacyPkiDeprecationQueue.init();
  certificateCleanupQueue.init();
  certificateV3Queue.init();
  digicertCaQueue.init();
  digicertRevocationSyncQueue.init();
  scepIntuneRevocationSyncQueue.init();
  pamSessionExpirationService.init();
  pamSessionActivityService.init();
  godaddyCaQueue.init();
  zerosslCaQueue.init();
  caAutoRenewalQueue.startDailyAutoRenewalJob();
  signerAutoRenewalQueue.start();
  signerIssuanceService.start();
  await microsoftTeamsService.start();
  await eventBusService.init();

  const memberPermissionAuditService = memberPermissionAuditServiceFactory({
    projectPermissionService,
    secretsPermissionService
  });

  // inject all services
  server.decorate<FastifyZodProvider["services"]>("services", {
    login: loginService,
    password: passwordService,
    accountRecovery: accountRecoveryService,
    signup: signupService,
    user: userService,
    group: groupService,
    groupProject: groupProjectService,
    org: orgService,
    orgDeletion: orgDeletionService,
    subOrganization: subOrgService,
    oidc: oidcService,
    authToken: tokenService,
    oauthClient: oauthClientService,
    oidcIssuer: oidcIssuerService,
    superAdmin: superAdminService,
    cronJob,
    kmsDataKeyService,
    kmsRootKeyService,
    offlineUsageReport: offlineUsageReportService,
    orgProductStats: orgProductStatsService,
    project: projectService,
    projectMembership: projectMembershipService,
    projectKey: projectKeyService,
    projectEnv: projectEnvService,
    secret: secretService,
    secretValueTracking: secretValueTrackingService,
    secretReplication: secretReplicationService,
    secretTag: secretTagService,
    secretValidationRule: secretValidationRuleService,
    folder: folderService,
    resourceMetadata: resourceMetadataService,
    secretImport: secretImportService,
    projectFolderGrant: projectFolderGrantService,
    projectBot: projectBotService,
    integration: integrationService,
    integrationAuth: integrationAuthService,
    webhook: webhookService,
    serviceToken: serviceTokenService,
    identityV1: identityService,
    identityV2: identityV2Service,
    identityAuthTemplate: identityAuthTemplateService,
    identityAccessToken: identityAccessTokenService,
    identityTokenAuth: identityTokenAuthService,
    identityUa: identityUaService,
    identityKubernetesAuth: identityKubernetesAuthService,
    identityGcpAuth: identityGcpAuthService,
    identityAliCloudAuth: identityAliCloudAuthService,
    identityAwsAuth: identityAwsAuthService,
    identityAzureAuth: identityAzureAuthService,
    identityOciAuth: identityOciAuthService,
    identityTlsCertAuth: identityTlsCertAuthService,
    identityOidcAuth: identityOidcAuthService,
    identityJwtAuth: identityJwtAuthService,
    identitySpiffeAuth: identitySpiffeAuthService,
    identityLdapAuth: identityLdapAuthService,
    secretAccessApprovalPolicy: secretAccessApprovalPolicyService,
    secretAccessApprovalRequest: secretAccessApprovalRequestService,
    secretChangePolicy: secretChangePolicyService,
    secretChangeRequest: secretChangeRequestService,
    dynamicSecret: dynamicSecretService,
    dynamicSecretLease: dynamicSecretLeaseService,
    saml: samlService,
    ldap: ldapService,
    auditLog: auditLogService,
    auditLogAiFilter: auditLogAiFilterService,
    auditLogRecorderService: domains.auditLog.auditLogRecorderService,
    auditLogStream: auditLogStreamService,
    auditLogSettings: auditLogSettingsService,
    certificate: certificateService,
    certificateCleanup: certificateCleanupService,
    certificateInventoryView: certificateInventoryViewService,
    certificateV3: certificateV3Service,
    certificateRequest: certificateRequestService,
    certificateEstV3: certificateEstV3Service,
    certificateAuthority: certificateAuthorityService,
    internalCertificateAuthority: internalCertificateAuthorityService,
    certificateAuthorityCrossSignedCert: certificateAuthorityCrossSignedCertService,
    caSigningConfig: caSigningConfigService,
    certificateTemplate: certificateTemplateService,
    certificatePolicy: certificatePolicyService,
    certificateProfile: certificateProfileService,
    pkiApplication: pkiApplicationService,
    pkiApplicationMembership: pkiApplicationMembershipService,
    signerMembership: signerMembershipService,
    signerPolicy: signerPolicyService,
    pkiApplicationEnrollment: pkiApplicationEnrollmentService,
    certManagerProjectResolver,
    pamProjectResolver,
    agentVaultProjectResolver,
    agentVaultAccessBundle: agentVaultAccessBundleService,
    agentVaultOauth: agentVaultOauthService,
    agentVaultVariable: agentVaultVariableService,
    agentVaultPersonalValue: agentVaultPersonalValueService,
    agentVaultSkill: agentVaultSkillService,
    agentVaultHook: agentVaultHookService,
    agentVaultProxy: agentVaultProxyService,
    agentVaultAccessService: domains.agentVault.agentVaultAccessService,
    projectManagement: domains.projectManagement.projectManagementService,
    agentVaultUsageService: domains.agentVault.agentVaultUsageService,
    agentVaultFreeUsageNotice: agentVaultFreeUsageNoticeService,
    agentVaultSession: agentVaultSessionService,
    agentVaultSessionLog: agentVaultSessionLogService,
    agentVaultMembership: agentVaultMembershipService,
    agentVaultDelegation: agentVaultDelegationService,
    pamAccountTemplate: pamAccountTemplateService,
    pamFolder: pamFolderService,
    pamAccount: pamAccountService,
    pamDiscovery: pamDiscoveryService,
    pamAccountRotation: pamAccountRotationService,
    pamAccountHeartbeat: pamAccountHeartbeatService,
    pamMembership: pamMembershipService,
    pamSession: pamSessionService,
    pamSessionChunk: pamSessionChunkService,
    pamSessionActivity: pamSessionActivityService,
    pamAccessRequest: pamAccessRequestService,
    pamDevicePosture: pamDevicePostureService,
    pamWebAccess: pamWebAccessService,
    certManagerInstance: certManagerInstanceService,
    certManagerExport: certManagerExportService,
    certificateAuthorityCrl: certificateAuthorityCrlService,
    certificateAuthorityOcsp: certificateAuthorityOcspService,
    certificateEst: certificateEstService,
    pkiAcme: pkiAcmeService,
    pkiScep: pkiScepService,
    microsoftAutoenrollment: microsoftAutoenrollmentService,
    pit: pitService,
    pkiAlert: pkiAlertService,
    pkiCollection: pkiCollectionService,
    pkiSubscriber: pkiSubscriberService,
    pkiSync: pkiSyncService,
    pkiDiscovery: pkiDiscoveryService,
    pkiInstallation: pkiInstallationService,
    pkiSigner: signerService,
    pkiTemplate: pkiTemplateService,
    secretScanning: secretScanningService,
    licenseService,
    instanceConfigService,
    actorContextService,
    blocklistService: domains.blocklist.blocklistService,
    orgPermissionService,
    memberPermissionAudit: memberPermissionAuditService,
    trustedIp: trustedIpService,
    scim: scimService,
    telemetry: telemetryService,
    updateCheck: updateCheckService,
    secretSharing: secretSharingService,
    userActivation: userActivationService,
    userEngagement: userEngagementService,
    externalKms: externalKmsService,
    cmek: cmekService,
    projectAccessNotifier,
    slack: slackService,
    approvalSlackInteraction: approvalSlackInteractionService,
    workflowIntegration: workflowIntegrationService,
    migration: migrationService,
    externalGroupOrgRoleMapping: externalGroupOrgRoleMappingService,
    totp: totpService,
    webAuthn: webAuthnService,
    mfaRecoveryCode: mfaRecoveryCodeService,
    appConnection: appConnectionService,
    hsmConnector: hsmConnectorService,
    secretSync: secretSyncService,
    kmip: kmipService,
    kmipOperation: kmipOperationService,
    kmipServer: kmipServerService,
    relay: relayService,
    gatewayV2: gatewayV2Service,
    gatewayPool: gatewayPoolService,
    resourceAuthMethod: resourceAuthMethodService,
    secretRotationV2: secretRotationV2Service,
    microsoftTeams: microsoftTeamsService,
    assumePrivileges: assumePrivilegeService,
    insights: insightsService,
    secretReadActivity: secretReadActivityService,
    auditReport: auditReportService,
    githubOrgSync: githubOrgSyncConfigService,
    gitHubApp: gitHubAppService,
    honeyTokenConfig: honeyTokenConfigService,
    honeyToken: honeyTokenService,
    proxiedService: proxiedServiceService,
    agentProxyCa: agentProxyCaService,
    folderCommit: folderCommitService,
    secretScanningV2: secretScanningV2Service,
    secretScanningV2Instance: secretScanningV2InstanceService,
    secretScanningV2ProjectResolver,
    reminder: reminderService,
    eventBus: eventBusService,
    projectEvents: projectEventsService,
    projectEventsSSE: projectEventsSSEService,
    alert: alertService,
    alertChannelTest: alertChannelTestService,
    announcement: announcementService,
    mfaSession: mfaSessionService,
    membershipUser: membershipUserService,
    membershipIdentity: membershipIdentityService,
    membershipGroup: membershipGroupService,
    folderPermission: folderPermissionService,
    identityProject: identityProjectService,
    convertor: convertorService,
    pkiAlertV2: pkiAlertV2Service,
    approvalPolicy: approvalPolicyService,
    delegatedApproval: delegatedApprovalService,
    delegatedApprovalCallback: delegatedApprovalCallbackService,
    ai: aiService,
    appConnectionCredentialRotation: appConnectionCredentialRotationService,
    caAutoRenewalQueue
  });

  // Expose services globally for e2e tests (only available inside the encapsulated plugin context)
  if (process.env.NODE_ENV === "test") {
    // @ts-expect-error type - expose for e2e test access
    globalThis.testServices = server.services;
  }

  // Not gated by run mode, unlike the cron manager above: these refresh this process's own state
  // (license plan, Microsoft Teams bot), so an API pod that stopped running them would serve stale
  // config rather than shed background work.
  const cronJobs: TLocalRefreshHandle[] = [];
  const blocklistSyncJob = domains.blocklist.startBackgroundSync();
  if (blocklistSyncJob) {
    cronJobs.push(blocklistSyncJob);
  }
  if (appCfg.isProductionMode) {
    const licenseSyncJob = domains.license.startBackgroundSync();
    if (licenseSyncJob) {
      cronJobs.push(licenseSyncJob);
    }

    const microsoftTeamsSyncJob = await microsoftTeamsService.initializeBackgroundSync();
    if (microsoftTeamsSyncJob) {
      cronJobs.push(microsoftTeamsSyncJob);
    }
  }

  server.decorate<FastifyZodProvider["store"]>("store", {
    user: userDAL,
    kmipClient: kmipClientDAL
  });

  const shouldForwardWritesToPrimaryInstance = Boolean(envConfig.INFISICAL_PRIMARY_INSTANCE_URL);
  if (shouldForwardWritesToPrimaryInstance) {
    logger.info(`Infisical primary instance is configured: ${envConfig.INFISICAL_PRIMARY_INSTANCE_URL}`);

    await server.register(forwardWritesToPrimary, { primaryUrl: envConfig.INFISICAL_PRIMARY_INSTANCE_URL as string });
  }

  await server.register(injectIdentity, { shouldForwardWritesToPrimaryInstance });
  await server.register(injectAssumePrivilege);
  await server.register(injectActorContext);
  await server.register(injectPamProjectId);
  await server.register(injectRateLimits);
  await server.register(secretsOrgBudget, { keyStore });
  await server.register(identityLoginRateLimit, { keyStore, identityDAL, licenseService, organizationsService });
  await server.register(secretReadConcurrencyLimit);
  await server.register(injectAuditLogInfo);
  await server.register(injectPermissionDeniedAuditLog);

  await registerApiRoutes(server, {
    instanceConfigService,
    domains,
    isApiRunModeEnabled: envConfig.isApiRunModeEnabled
  });

  server.addHook("onClose", async () => {
    gatewayLoadTracker.shutdown();
    cronJobs.forEach((job) => job.stop());
    await cronJob.stop();
    await workerHeartbeat.stop();
    await domains.events.stop();
    await telemetryService.flushAll();
    await eventBusService.close();
    await projectEventsSSEService.close();
  });
};
