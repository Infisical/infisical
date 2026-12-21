import { Meter } from "../../../ce/models/meter";

export type TFeatureMapping = {
  // Must match a License Server feature registry key (a separate repo); a wrong key means the feature
  // is never projected onto the plan.
  v2Key: string;
  // The TInstanceFeatures field this maps to (drives the completeness test); dotted for nested fields
  // (e.g. "rateLimits.readLimit"). null when the feature has no plan field to write.
  v1Field: string | null;
  // Registry keys a boolean feature was previously sold under; any of them being on turns the feature on.
  legacyV2Keys?: string[];
};

// Org-wide capabilities that are not tied to a single product: identity and access, audit, KMS/HSM,
// gateways, instance controls, and the org-level caps and rate limits.
const platformMappings: TFeatureMapping[] = [
  {
    // v2's `identities` is a usage meter (reported count); the identity cap is a separate v2 feature
    // (max_identity_limit) mapped below, so the meter itself maps to no v1 field.
    v2Key: Meter.Identities.key,
    v1Field: null
  },
  {
    v2Key: "audit_retention_days",
    v1Field: "auditLogsRetentionDays"
  },
  {
    // v2's sso_enforcement is the general "can enforce SSO" entitlement; v1 has no single field for it
    // (SAML/OIDC enforcement rides on the samlSSO/oidcSSO capabilities, Google on enforceGoogleSSO).
    v2Key: "sso_enforcement",
    v1Field: null
  },
  {
    v2Key: "rbac",
    v1Field: "rbac"
  },
  {
    v2Key: "groups",
    v1Field: "groups"
  },
  {
    v2Key: "ip_allowlisting",
    v1Field: "ipAllowlisting"
  },
  {
    v2Key: "saml_sso",
    v1Field: "samlSSO"
  },
  {
    v2Key: "oidc_sso",
    v1Field: "oidcSSO"
  },
  {
    v2Key: "ldap",
    v1Field: "ldap"
  },
  {
    v2Key: "scim",
    v1Field: "scim"
  },
  {
    v2Key: "enforce_google_sso",
    v1Field: "enforceGoogleSSO"
  },
  {
    v2Key: "enforce_mfa",
    v1Field: "enforceMfa"
  },
  {
    v2Key: "github_org_sync",
    v1Field: "githubOrgSync"
  },
  {
    v2Key: "machine_identity_auth_templates",
    v1Field: "machineIdentityAuthTemplates"
  },
  {
    v2Key: "sub_organization",
    v1Field: "subOrganization"
  },
  {
    v2Key: "instance_user_management",
    v1Field: "instanceUserManagement"
  },
  {
    v2Key: "project_templates",
    v1Field: "projectTemplates"
  },
  {
    v2Key: "event_subscriptions",
    v1Field: "eventSubscriptions"
  },
  {
    // App connections back secret syncs, rotations, cert syncs and PAM, so they are platform-level.
    v2Key: "enterprise_app_connections",
    v1Field: "enterpriseAppConnections"
  },
  {
    v2Key: "audit_logs",
    v1Field: "auditLogs"
  },
  {
    v2Key: "audit_log_streams",
    v1Field: "auditLogStreams"
  },
  {
    v2Key: "hsm",
    v1Field: "hsm"
  },
  {
    v2Key: "external_kms",
    v1Field: "externalKms"
  },
  {
    v2Key: "kms_pqc",
    v1Field: "kmsPqc"
  },
  {
    v2Key: "kmip",
    v1Field: "kmip"
  },
  {
    v2Key: "fips",
    v1Field: "fips"
  },
  {
    v2Key: "gateway",
    v1Field: "gateway"
  },
  {
    v2Key: "gateway_pool",
    v1Field: "gatewayPool"
  },
  {
    v2Key: "custom_alerts",
    v1Field: "customAlerts"
  },
  {
    v2Key: "environment_limit",
    v1Field: "environmentLimit"
  },
  {
    // Max identities allowed. Dedicated cap feature, separate from the `identities` usage meter.
    v2Key: "max_identity_limit",
    v1Field: "identityLimit"
  },
  {
    v2Key: "audit_log_stream_limit",
    v1Field: "auditLogStreamLimit"
  },
  {
    v2Key: "read_rate_limit",
    v1Field: "rateLimits.readLimit"
  },
  {
    v2Key: "write_rate_limit",
    v1Field: "rateLimits.writeLimit"
  },
  {
    v2Key: "secrets_rate_limit",
    v1Field: "rateLimits.secretsLimit"
  },
  {
    // One count per root organization across every authenticated route; null means no ceiling.
    v2Key: "org_rate_limit",
    v1Field: "rateLimits.orgLimit"
  },
  {
    v2Key: "platform_sub_orgs_per_org_limit",
    v1Field: "platformSubOrgsPerOrgLimit"
  },
  {
    v2Key: "platform_universal_auth_client_secrets_per_identity_limit",
    v1Field: "platformUniversalAuthClientSecretsPerIdentityLimit"
  },
  {
    v2Key: "platform_token_auth_tokens_per_identity_limit",
    v1Field: "platformTokenAuthTokensPerIdentityLimit"
  },
  {
    v2Key: "platform_groups_per_org_limit",
    v1Field: "platformGroupsPerOrgLimit"
  },
  {
    v2Key: "platform_org_roles_per_org_limit",
    v1Field: "platformOrgRolesPerOrgLimit"
  },
  {
    v2Key: "platform_project_roles_per_project_limit",
    v1Field: "platformProjectRolesPerProjectLimit"
  },
  {
    v2Key: "platform_privileges_per_membership_limit",
    v1Field: "platformPrivilegesPerMembershipLimit"
  },
  {
    v2Key: "platform_group_memberships_per_project_limit",
    v1Field: "platformGroupMembershipsPerProjectLimit"
  },
  {
    v2Key: "platform_scim_tokens_per_org_limit",
    v1Field: "platformScimTokensPerOrgLimit"
  },
  {
    v2Key: "platform_ldap_group_maps_per_config_limit",
    v1Field: "platformLdapGroupMapsPerConfigLimit"
  },
  {
    v2Key: "platform_email_domains_per_org_limit",
    v1Field: "platformEmailDomainsPerOrgLimit"
  },
  {
    v2Key: "platform_oauth_clients_per_org_limit",
    v1Field: "platformOauthClientsPerOrgLimit"
  },
  {
    v2Key: "platform_workflow_integrations_per_org_limit",
    v1Field: "platformWorkflowIntegrationsPerOrgLimit"
  },
  {
    v2Key: "platform_incident_contacts_per_org_limit",
    v1Field: "platformIncidentContactsPerOrgLimit"
  },
  {
    v2Key: "platform_identity_auth_templates_per_org_limit",
    v1Field: "platformIdentityAuthTemplatesPerOrgLimit"
  },
  {
    v2Key: "platform_external_kms_per_org_limit",
    v1Field: "platformExternalKmsPerOrgLimit"
  },
  {
    v2Key: "platform_app_connections_per_org_limit",
    v1Field: "platformAppConnectionsPerOrgLimit"
  },
  {
    v2Key: "platform_gateways_per_org_limit",
    v1Field: "platformGatewaysPerOrgLimit"
  },
  {
    v2Key: "platform_gateway_pools_per_org_limit",
    v1Field: "platformGatewayPoolsPerOrgLimit"
  },
  {
    v2Key: "platform_relays_per_org_limit",
    v1Field: "platformRelaysPerOrgLimit"
  },
  {
    v2Key: "platform_trusted_ips_per_project_limit",
    v1Field: "platformTrustedIpsPerProjectLimit"
  },
  {
    v2Key: "platform_alerts_per_scope_limit",
    v1Field: "platformAlertsPerScopeLimit"
  }
];

// Secrets Management: secret storage capabilities, syncs, sharing, scanning, and their caps.
const secretManagerMappings: TFeatureMapping[] = [
  {
    v2Key: "secret_versioning",
    v1Field: "secretVersioning"
  },
  {
    v2Key: "pit_recovery",
    v1Field: "pitRecovery"
  },
  {
    v2Key: "dynamic_secret",
    v1Field: "dynamicSecret"
  },
  {
    v2Key: "secret_approval",
    v1Field: "secretApproval"
  },
  {
    v2Key: "secret_rotation",
    v1Field: "secretRotation"
  },
  {
    v2Key: "secret_access_insights",
    v1Field: "secretAccessInsights"
  },
  {
    v2Key: "secrets_temporary_access",
    v1Field: "secretsTemporaryAccess"
  },
  {
    v2Key: "secret_scanning",
    v1Field: "secretScanning"
  },
  {
    v2Key: "secrets_brokering",
    v1Field: "secretsBrokering"
  },
  {
    v2Key: "enterprise_secret_syncs",
    v1Field: "enterpriseSecretSyncs"
  },
  {
    v2Key: "secret_share_external_branding",
    v1Field: "secretShareExternalBranding"
  },
  {
    v2Key: "cross_project_secret_sharing",
    v1Field: "crossProjectSecretSharing"
  },
  {
    v2Key: "honey_tokens",
    v1Field: "honeyTokens"
  },
  {
    // null (v1 default) means uncapped.
    v2Key: "secret_sync_limit",
    v1Field: "secretSyncLimit"
  },
  {
    v2Key: "honey_token_limit",
    v1Field: "honeyTokenLimit"
  },
  {
    v2Key: "secrets_folder_rbac",
    v1Field: "secretsFolderRbac"
  },
  {
    v2Key: "secrets_projects_per_org_limit",
    v1Field: "secretsProjectsPerOrgLimit"
  },
  {
    v2Key: "secrets_tags_per_project_limit",
    v1Field: "secretsTagsPerProjectLimit"
  },
  {
    v2Key: "secrets_imports_per_folder_limit",
    v1Field: "secretsImportsPerFolderLimit"
  },
  {
    v2Key: "secrets_syncs_per_project_limit",
    v1Field: "secretsSyncsPerProjectLimit"
  },
  {
    v2Key: "secrets_rotations_per_project_limit",
    v1Field: "secretsRotationsPerProjectLimit"
  },
  {
    v2Key: "secrets_webhooks_per_project_limit",
    v1Field: "secretsWebhooksPerProjectLimit"
  },
  {
    v2Key: "secrets_service_tokens_per_project_limit",
    v1Field: "secretsServiceTokensPerProjectLimit"
  },
  {
    v2Key: "secrets_integration_auths_per_project_limit",
    v1Field: "secretsIntegrationAuthsPerProjectLimit"
  },
  {
    v2Key: "secrets_approval_policies_per_environment_limit",
    v1Field: "secretsApprovalPoliciesPerEnvironmentLimit"
  },
  {
    v2Key: "secrets_project_templates_per_org_limit",
    v1Field: "secretsProjectTemplatesPerOrgLimit"
  },
  {
    v2Key: "secrets_validation_rules_per_environment_limit",
    v1Field: "secretsValidationRulesPerEnvironmentLimit"
  },
  {
    v2Key: "secrets_folders_per_environment_limit",
    v1Field: "secretsFoldersPerEnvironmentLimit"
  }
];

// Cert Manager / PKI: the product entitlement, enrollment protocols, cert syncs, CA caps and meters, and the Cloud
// resource caps.
const certManagerMappings: TFeatureMapping[] = [
  {
    v2Key: "cert_manager",
    v1Field: "certManager"
  },
  {
    v2Key: "ca_crl",
    v1Field: "caCrl"
  },
  {
    v2Key: "pki_ocsp",
    v1Field: "pkiOcsp"
  },
  {
    v2Key: "pki_aws_kms_signing",
    v1Field: "pkiAwsKmsSigning"
  },
  {
    v2Key: "pki_est",
    v1Field: "pkiEst"
  },
  {
    v2Key: "pki_acme",
    v1Field: "pkiAcme"
  },
  {
    v2Key: "pki_scep",
    v1Field: "pkiScep"
  },
  {
    v2Key: "pki_microsoft_autoenrollment",
    v1Field: "pkiMicrosoftAutoenrollment"
  },
  {
    v2Key: "pki_pqc",
    v1Field: "pkiPqc"
  },
  {
    v2Key: "pki_code_signing",
    v1Field: "pkiCodeSigning"
  },
  {
    v2Key: "pki_enterprise_ca_integrations",
    v1Field: "pkiEnterpriseCaIntegrations"
  },
  {
    v2Key: "pki_external_intermediate_ca",
    v1Field: "pkiExternalIntermediateCa"
  },
  {
    v2Key: "pki_cross_signed_ca",
    v1Field: "pkiCrossSignedCa"
  },
  {
    v2Key: "pki_discovery",
    v1Field: "pkiDiscovery"
  },
  {
    v2Key: "pki_enterprise_alerting",
    v1Field: "pkiEnterpriseAlerting"
  },
  {
    v2Key: "pki_approvals",
    v1Field: "pkiApprovals"
  },
  {
    v2Key: "pki_syncs",
    v1Field: "pkiSyncs"
  },
  {
    v2Key: "max_sans_per_certificate",
    v1Field: "maxSansPerCertificate"
  },
  {
    // Counted by quotaKey rather than by row, so a renewal or re-enrollment is not a second unit.
    v2Key: "max_certificates",
    v1Field: "maxCertificates"
  },
  {
    // Wildcard certificates, counted the same way. 0 means the plan has no wildcard support at all,
    // which is how the free tier withholds them; these also count toward max_certificates.
    v2Key: "max_wildcard_certificates",
    v1Field: "maxWildcardCertificates"
  },
  {
    // v2's `internal_cas` is a usage meter; the internal-CA cap is a separate v2 feature
    // (max_internal_cas) mapped below, so the meter itself maps to no v1 field.
    v2Key: Meter.InternalCas.key,
    v1Field: null
  },
  {
    v2Key: Meter.ActiveCerts.key,
    v1Field: null
  },
  {
    // Usage meter only; the cap is max_wildcard_certificates, mapped separately below.
    v2Key: Meter.WildcardCerts.key,
    v1Field: null
  },
  {
    // Dedicated cap feature, separate from the `internal_cas` usage meter though both count the same
    // set. The per-contract enterprise lever: caps internal CAs, leaves external and ACME unlimited.
    v2Key: "max_internal_cas",
    v1Field: "maxInternalCas"
  },
  {
    // Separate from max_internal_cas because the tiers differ: free grants one CA of either kind,
    // enterprise caps internal CAs only. Both enforced, whichever binds first.
    v2Key: "max_cas",
    v1Field: "maxCas"
  },
  {
    v2Key: "pki_applications_per_org_limit",
    v1Field: "pkiApplicationsPerOrgLimit"
  },
  {
    v2Key: "pki_certificate_profiles_per_org_limit",
    v1Field: "pkiCertificateProfilesPerOrgLimit"
  },
  {
    v2Key: "pki_certificate_policies_per_org_limit",
    v1Field: "pkiCertificatePoliciesPerOrgLimit"
  },
  {
    v2Key: "pki_syncs_per_org_limit",
    v1Field: "pkiSyncsPerOrgLimit"
  },
  {
    v2Key: "pki_signers_per_org_limit",
    v1Field: "pkiSignersPerOrgLimit"
  },
  {
    v2Key: "pki_discovery_jobs_per_org_limit",
    v1Field: "pkiDiscoveryJobsPerOrgLimit"
  },
  {
    v2Key: "pki_approval_policies_per_org_limit",
    v1Field: "pkiApprovalPoliciesPerOrgLimit"
  },
  {
    v2Key: "pki_members_per_application_limit",
    v1Field: "pkiMembersPerApplicationLimit"
  },
  {
    v2Key: "pki_pending_certificate_requests_per_org_limit",
    v1Field: "pkiPendingCertificateRequestsPerOrgLimit"
  },
  {
    v2Key: "pki_certificates_per_application_limit",
    v1Field: "pkiCertificatesPerApplicationLimit"
  }
];

// PAM: the product entitlement, its add-ons, the account cap, and the Cloud resource caps.
const pamMappings: TFeatureMapping[] = [
  {
    v2Key: "pam",
    v1Field: "pam"
  },
  {
    v2Key: "enterprise_pam_account",
    v1Field: "enterprisePamAccount"
  },
  {
    v2Key: "pam_enterprise_alerting",
    v1Field: "pamEnterpriseAlerting",
    legacyV2Keys: ["pam_slack_notifications"]
  },
  {
    // Max PAM accounts allowed. null (v1 default) means uncapped.
    v2Key: "max_pam_accounts",
    v1Field: "maxPamAccounts"
  },
  {
    v2Key: "pam_folders_per_org_limit",
    v1Field: "pamFoldersPerOrgLimit"
  },
  {
    v2Key: "pam_accounts_per_folder_limit",
    v1Field: "pamAccountsPerFolderLimit"
  },
  {
    v2Key: "pam_account_templates_per_org_limit",
    v1Field: "pamAccountTemplatesPerOrgLimit"
  },
  {
    v2Key: "pam_discovery_sources_per_org_limit",
    v1Field: "pamDiscoverySourcesPerOrgLimit"
  },
  {
    v2Key: "pam_members_per_folder_limit",
    v1Field: "pamMembersPerFolderLimit"
  },
  {
    v2Key: "pam_members_per_account_limit",
    v1Field: "pamMembersPerAccountLimit"
  },
  {
    v2Key: "pam_pending_access_requests_per_user_limit",
    v1Field: "pamPendingAccessRequestsPerUserLimit"
  },
  {
    v2Key: "pam_postgres_recording_storage_gb_per_org_limit",
    v1Field: "pamPostgresRecordingStorageGbPerOrgLimit"
  },
  {
    v2Key: "pam_active_postgres_recording_sessions_per_org_limit",
    v1Field: "pamActivePostgresRecordingSessionsPerOrgLimit"
  },
  {
    v2Key: "pam_discovered_accounts_per_source_limit",
    v1Field: "pamDiscoveredAccountsPerSourceLimit"
  },
  {
    v2Key: "pam_dependencies_per_account_limit",
    v1Field: "pamDependenciesPerAccountLimit"
  },
  {
    v2Key: "pam_cli_sessions_per_user_limit",
    v1Field: "pamCliSessionsPerUserLimit"
  }
];

// Agent Vault: the product entitlement (null leaves it open, like pam), then session logs: external storage (the
// customer's own bucket), default storage (the instance's bucket), how many days default storage keeps them, and
// whether hooks can be added or changed (on for every plan). The retention key is a placeholder until the License
// Server has it.
const agentVaultMappings: TFeatureMapping[] = [
  {
    v2Key: "agent_vault",
    v1Field: "agentVault"
  },
  {
    v2Key: "agent_vault_byo_s3",
    v1Field: "agentVaultByoS3"
  },
  {
    v2Key: "agent_vault_managed_storage",
    v1Field: "agentVaultManagedStorage"
  },
  {
    v2Key: "agent_vault_session_log_retention_days",
    v1Field: "agentVaultSessionLogRetentionDays"
  },
  {
    v2Key: "agent_vault_hooks",
    v1Field: "agentVaultHooks"
  }
];

export const FEATURE_MAPPINGS: TFeatureMapping[] = [
  ...platformMappings,
  ...secretManagerMappings,
  ...certManagerMappings,
  ...pamMappings,
  ...agentVaultMappings
];

// TInstanceFeatures keys the completeness test skips: live usage counters, plan metadata, and fields with no
// License Server v2 feature.
export const EXCLUDED_FIELDS: ReadonlySet<string> = new Set([
  "_id",
  "slug",
  "tier",
  "status",
  "trial_end",
  "has_used_trial",
  "environmentsUsed",
  "workspaceLimit",
  "memberLimit",
  "pkiLegacyTemplates"
]);
