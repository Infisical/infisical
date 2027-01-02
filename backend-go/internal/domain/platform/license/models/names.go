// Code generated from backend/src/domains/platform/license/ce/models (plan.ts, resource-limits.ts); keep in sync with the TS enums.

package models

// PlanFeature names a boolean plan flag; each value is the plan field holding it.
type PlanFeature string

const (
	FeatureDynamicSecret                PlanFeature = "dynamicSecret"
	FeatureSubOrganization              PlanFeature = "subOrganization"
	FeaturePitRecovery                  PlanFeature = "pitRecovery"
	FeatureIpAllowlisting               PlanFeature = "ipAllowlisting"
	FeatureRbac                         PlanFeature = "rbac"
	FeatureCustomAlerts                 PlanFeature = "customAlerts"
	FeatureAuditLogs                    PlanFeature = "auditLogs"
	FeatureAuditLogStreams              PlanFeature = "auditLogStreams"
	FeatureGithubOrgSync                PlanFeature = "githubOrgSync"
	FeatureSamlSso                      PlanFeature = "samlSSO"
	FeatureEnforceGoogleSso             PlanFeature = "enforceGoogleSSO"
	FeatureHsm                          PlanFeature = "hsm"
	FeatureOidcSso                      PlanFeature = "oidcSSO"
	FeatureSecretAccessInsights         PlanFeature = "secretAccessInsights"
	FeatureScim                         PlanFeature = "scim"
	FeatureLdap                         PlanFeature = "ldap"
	FeatureGroups                       PlanFeature = "groups"
	FeatureSecretApproval               PlanFeature = "secretApproval"
	FeatureSecretRotation               PlanFeature = "secretRotation"
	FeatureExternalKms                  PlanFeature = "externalKms"
	FeatureKmsPqc                       PlanFeature = "kmsPqc"
	FeatureEnforceMfa                   PlanFeature = "enforceMfa"
	FeatureProjectTemplates             PlanFeature = "projectTemplates"
	FeatureKmip                         PlanFeature = "kmip"
	FeatureGateway                      PlanFeature = "gateway"
	FeatureGatewayPool                  PlanFeature = "gatewayPool"
	FeaturePamEnterpriseAlerting        PlanFeature = "pamEnterpriseAlerting"
	FeatureSecretScanning               PlanFeature = "secretScanning"
	FeatureEnterpriseSecretSyncs        PlanFeature = "enterpriseSecretSyncs"
	FeatureEnterpriseAppConnections     PlanFeature = "enterpriseAppConnections"
	FeatureMachineIdentityAuthTemplates PlanFeature = "machineIdentityAuthTemplates"
	FeatureEventSubscriptions           PlanFeature = "eventSubscriptions"
	FeatureSecretShareExternalBranding  PlanFeature = "secretShareExternalBranding"
	FeatureHoneyTokens                  PlanFeature = "honeyTokens"
	FeatureSecretsBrokering             PlanFeature = "secretsBrokering"
	FeatureAgentVaultByoS3              PlanFeature = "agentVaultByoS3"
	FeatureAgentVaultManagedStorage     PlanFeature = "agentVaultManagedStorage"
	FeatureAgentVaultHooks              PlanFeature = "agentVaultHooks"
	FeaturePkiEst                       PlanFeature = "pkiEst"
	FeaturePkiScep                      PlanFeature = "pkiScep"
	FeaturePkiMicrosoftAutoenrollment   PlanFeature = "pkiMicrosoftAutoenrollment"
	FeaturePkiPqc                       PlanFeature = "pkiPqc"
	FeaturePkiOcsp                      PlanFeature = "pkiOcsp"
	FeaturePkiAwsKmsSigning             PlanFeature = "pkiAwsKmsSigning"
	FeaturePkiEnterpriseCaIntegrations  PlanFeature = "pkiEnterpriseCaIntegrations"
	FeaturePkiExternalIntermediateCa    PlanFeature = "pkiExternalIntermediateCa"
	FeaturePkiCrossSignedCa             PlanFeature = "pkiCrossSignedCa"
	FeaturePkiDiscovery                 PlanFeature = "pkiDiscovery"
	FeaturePkiEnterpriseAlerting        PlanFeature = "pkiEnterpriseAlerting"
	FeaturePkiApprovals                 PlanFeature = "pkiApprovals"
	FeaturePkiSyncs                     PlanFeature = "pkiSyncs"
	FeaturePkiCodeSigning               PlanFeature = "pkiCodeSigning"
	FeatureCrossProjectSecretSharing    PlanFeature = "crossProjectSecretSharing"
	FeatureSecretsFolderRbac            PlanFeature = "secretsFolderRbac"
	FeatureCaCrl                        PlanFeature = "caCrl"
)

// PlanProduct is a product a plan can switch off. A product the plan says nothing about (null) stays available.
type PlanProduct string

const (
	ProductPam                    PlanProduct = "pam"
	ProductPamEnterpriseAccounts  PlanProduct = "enterprisePamAccount"
	ProductCertManager            PlanProduct = "certManager"
	ProductSecretsTemporaryAccess PlanProduct = "secretsTemporaryAccess"
	ProductAgentVault             PlanProduct = "agentVault"
)

// PlanLimit names a numeric cap; each value is the plan field holding it.
type PlanLimit string

const (
	LimitProjects                                      PlanLimit = "workspaceLimit"
	LimitIdentities                                    PlanLimit = "identityLimit"
	LimitEnvironments                                  PlanLimit = "environmentLimit"
	LimitAuditLogStreams                               PlanLimit = "auditLogStreamLimit"
	LimitHoneyTokens                                   PlanLimit = "honeyTokenLimit"
	LimitSecretSyncs                                   PlanLimit = "secretSyncLimit"
	LimitPamAccounts                                   PlanLimit = "maxPamAccounts"
	LimitCertificateAuthorities                        PlanLimit = "maxCas"
	LimitInternalCertificateAuthorities                PlanLimit = "maxInternalCas"
	LimitCertificates                                  PlanLimit = "maxCertificates"
	LimitWildcardCertificates                          PlanLimit = "maxWildcardCertificates"
	LimitSansPerCertificate                            PlanLimit = "maxSansPerCertificate"
	LimitSecretsProjectsPerOrg                         PlanLimit = "secretsProjectsPerOrgLimit"
	LimitSecretsTagsPerProject                         PlanLimit = "secretsTagsPerProjectLimit"
	LimitSecretsImportsPerFolder                       PlanLimit = "secretsImportsPerFolderLimit"
	LimitSecretsSyncsPerProject                        PlanLimit = "secretsSyncsPerProjectLimit"
	LimitSecretsRotationsPerProject                    PlanLimit = "secretsRotationsPerProjectLimit"
	LimitSecretsWebhooksPerProject                     PlanLimit = "secretsWebhooksPerProjectLimit"
	LimitSecretsServiceTokensPerProject                PlanLimit = "secretsServiceTokensPerProjectLimit"
	LimitSecretsIntegrationAuthsPerProject             PlanLimit = "secretsIntegrationAuthsPerProjectLimit"
	LimitSecretsApprovalPoliciesPerEnvironment         PlanLimit = "secretsApprovalPoliciesPerEnvironmentLimit"
	LimitSecretsProjectTemplatesPerOrg                 PlanLimit = "secretsProjectTemplatesPerOrgLimit"
	LimitSecretsValidationRulesPerEnvironment          PlanLimit = "secretsValidationRulesPerEnvironmentLimit"
	LimitSecretsFoldersPerEnvironment                  PlanLimit = "secretsFoldersPerEnvironmentLimit"
	LimitPamFoldersPerOrg                              PlanLimit = "pamFoldersPerOrgLimit"
	LimitPamAccountsPerFolder                          PlanLimit = "pamAccountsPerFolderLimit"
	LimitPamAccountTemplatesPerOrg                     PlanLimit = "pamAccountTemplatesPerOrgLimit"
	LimitPamDiscoverySourcesPerOrg                     PlanLimit = "pamDiscoverySourcesPerOrgLimit"
	LimitPamMembersPerFolder                           PlanLimit = "pamMembersPerFolderLimit"
	LimitPamMembersPerAccount                          PlanLimit = "pamMembersPerAccountLimit"
	LimitPamPendingAccessRequestsPerUser               PlanLimit = "pamPendingAccessRequestsPerUserLimit"
	LimitPamPostgresRecordingStorageGbPerOrg           PlanLimit = "pamPostgresRecordingStorageGbPerOrgLimit"
	LimitPamActivePostgresRecordingSessionsPerOrg      PlanLimit = "pamActivePostgresRecordingSessionsPerOrgLimit"
	LimitPamDiscoveredAccountsPerSource                PlanLimit = "pamDiscoveredAccountsPerSourceLimit"
	LimitPamDependenciesPerAccount                     PlanLimit = "pamDependenciesPerAccountLimit"
	LimitPamCliSessionsPerUser                         PlanLimit = "pamCliSessionsPerUserLimit"
	LimitPlatformSubOrgsPerOrg                         PlanLimit = "platformSubOrgsPerOrgLimit"
	LimitPlatformUniversalAuthClientSecretsPerIdentity PlanLimit = "platformUniversalAuthClientSecretsPerIdentityLimit"
	LimitPlatformTokenAuthTokensPerIdentity            PlanLimit = "platformTokenAuthTokensPerIdentityLimit"
	LimitPlatformGroupsPerOrg                          PlanLimit = "platformGroupsPerOrgLimit"
	LimitPlatformOrgRolesPerOrg                        PlanLimit = "platformOrgRolesPerOrgLimit"
	LimitPlatformProjectRolesPerProject                PlanLimit = "platformProjectRolesPerProjectLimit"
	LimitPlatformPrivilegesPerMembership               PlanLimit = "platformPrivilegesPerMembershipLimit"
	LimitPlatformGroupMembershipsPerProject            PlanLimit = "platformGroupMembershipsPerProjectLimit"
	LimitPlatformScimTokensPerOrg                      PlanLimit = "platformScimTokensPerOrgLimit"
	LimitPlatformLdapGroupMapsPerConfig                PlanLimit = "platformLdapGroupMapsPerConfigLimit"
	LimitPlatformEmailDomainsPerOrg                    PlanLimit = "platformEmailDomainsPerOrgLimit"
	LimitPlatformOauthClientsPerOrg                    PlanLimit = "platformOauthClientsPerOrgLimit"
	LimitPlatformWorkflowIntegrationsPerOrg            PlanLimit = "platformWorkflowIntegrationsPerOrgLimit"
	LimitPlatformIncidentContactsPerOrg                PlanLimit = "platformIncidentContactsPerOrgLimit"
	LimitPlatformIdentityAuthTemplatesPerOrg           PlanLimit = "platformIdentityAuthTemplatesPerOrgLimit"
	LimitPlatformExternalKmsPerOrg                     PlanLimit = "platformExternalKmsPerOrgLimit"
	LimitPlatformAppConnectionsPerOrg                  PlanLimit = "platformAppConnectionsPerOrgLimit"
	LimitPlatformGatewaysPerOrg                        PlanLimit = "platformGatewaysPerOrgLimit"
	LimitPlatformGatewayPoolsPerOrg                    PlanLimit = "platformGatewayPoolsPerOrgLimit"
	LimitPlatformRelaysPerOrg                          PlanLimit = "platformRelaysPerOrgLimit"
	LimitPlatformTrustedIpsPerProject                  PlanLimit = "platformTrustedIpsPerProjectLimit"
	LimitPlatformAlertsPerScope                        PlanLimit = "platformAlertsPerScopeLimit"
	LimitPkiApplicationsPerOrg                         PlanLimit = "pkiApplicationsPerOrgLimit"
	LimitPkiCertificateProfilesPerOrg                  PlanLimit = "pkiCertificateProfilesPerOrgLimit"
	LimitPkiCertificatePoliciesPerOrg                  PlanLimit = "pkiCertificatePoliciesPerOrgLimit"
	LimitPkiSyncsPerOrg                                PlanLimit = "pkiSyncsPerOrgLimit"
	LimitPkiSignersPerOrg                              PlanLimit = "pkiSignersPerOrgLimit"
	LimitPkiDiscoveryJobsPerOrg                        PlanLimit = "pkiDiscoveryJobsPerOrgLimit"
	LimitPkiApprovalPoliciesPerOrg                     PlanLimit = "pkiApprovalPoliciesPerOrgLimit"
	LimitPkiMembersPerApplication                      PlanLimit = "pkiMembersPerApplicationLimit"
	LimitPkiPendingCertificateRequestsPerOrg           PlanLimit = "pkiPendingCertificateRequestsPerOrgLimit"
	LimitPkiCertificatesPerApplication                 PlanLimit = "pkiCertificatesPerApplicationLimit"
)

// featureNames are shown to the customer when a feature is refused.
var featureNames = map[PlanFeature]string{
	FeatureDynamicSecret:                "Dynamic Secrets",
	FeatureSubOrganization:              "Sub-organizations",
	FeaturePitRecovery:                  "Point-in-time Recovery",
	FeatureIpAllowlisting:               "IP Allowlisting",
	FeatureRbac:                         "Role-based Access Control",
	FeatureCustomAlerts:                 "Custom Alerts",
	FeatureAuditLogs:                    "Audit Logs",
	FeatureAuditLogStreams:              "Audit Log Streams",
	FeatureGithubOrgSync:                "GitHub Organization Sync",
	FeatureSamlSso:                      "SAML SSO",
	FeatureEnforceGoogleSso:             "Google SSO Enforcement",
	FeatureHsm:                          "HSM",
	FeatureOidcSso:                      "OIDC SSO",
	FeatureSecretAccessInsights:         "Secret Access Insights",
	FeatureScim:                         "SCIM",
	FeatureLdap:                         "LDAP",
	FeatureGroups:                       "Groups",
	FeatureSecretApproval:               "Secret Approvals",
	FeatureSecretRotation:               "Secret Rotation",
	FeatureExternalKms:                  "External KMS",
	FeatureKmsPqc:                       "Post-quantum KMS Keys",
	FeatureEnforceMfa:                   "MFA Enforcement",
	FeatureProjectTemplates:             "Project Templates",
	FeatureKmip:                         "KMIP",
	FeatureGateway:                      "Gateways",
	FeatureGatewayPool:                  "Gateway Pools",
	FeaturePamEnterpriseAlerting:        "PAM Alerting",
	FeatureSecretScanning:               "Secret Scanning",
	FeatureEnterpriseSecretSyncs:        "Enterprise Secret Syncs",
	FeatureEnterpriseAppConnections:     "Enterprise App Connections",
	FeatureMachineIdentityAuthTemplates: "Machine Identity Auth Templates",
	FeatureEventSubscriptions:           "Event Subscriptions",
	FeatureSecretShareExternalBranding:  "Secret Sharing Branding",
	FeatureHoneyTokens:                  "Honey Tokens",
	FeatureSecretsBrokering:             "Secrets Brokering",
	FeatureAgentVaultByoS3:              "Agent Vault Bring-your-own Storage",
	FeatureAgentVaultManagedStorage:     "Agent Vault Managed Storage",
	FeatureAgentVaultHooks:              "Agent Vault Hooks",
	FeaturePkiEst:                       "EST Enrollment",
	FeaturePkiScep:                      "SCEP Enrollment",
	FeaturePkiMicrosoftAutoenrollment:   "Microsoft Autoenrollment",
	FeaturePkiPqc:                       "Post-quantum Certificates",
	FeaturePkiOcsp:                      "OCSP",
	FeaturePkiAwsKmsSigning:             "AWS KMS Certificate Signing",
	FeaturePkiEnterpriseCaIntegrations:  "Enterprise CA Integrations",
	FeaturePkiExternalIntermediateCa:    "External Intermediate CAs",
	FeaturePkiCrossSignedCa:             "Cross-signed CAs",
	FeaturePkiDiscovery:                 "Certificate Discovery",
	FeaturePkiEnterpriseAlerting:        "Certificate Alerting",
	FeaturePkiApprovals:                 "Certificate Approvals",
	FeaturePkiSyncs:                     "Certificate Syncs",
	FeaturePkiCodeSigning:               "Code Signing",
	FeatureCrossProjectSecretSharing:    "Cross-project Secret Sharing",
	FeatureSecretsFolderRbac:            "Folder-level Access Control",
	FeatureCaCrl:                        "Certificate Revocation Lists",
}

// ResourceLimit names a cap that keeps one tenant from filling the database.
type ResourceLimit string

const (
	ResourceProjectsPerOrg                           ResourceLimit = "projectsPerOrg"
	ResourceTagsPerProject                           ResourceLimit = "tagsPerProject"
	ResourceImportsPerFolder                         ResourceLimit = "importsPerFolder"
	ResourceSecretSyncsPerProject                    ResourceLimit = "secretSyncsPerProject"
	ResourceSecretRotationsPerProject                ResourceLimit = "secretRotationsPerProject"
	ResourceWebhooksPerProject                       ResourceLimit = "webhooksPerProject"
	ResourceServiceTokensPerProject                  ResourceLimit = "serviceTokensPerProject"
	ResourceIntegrationAuthsPerProject               ResourceLimit = "integrationAuthsPerProject"
	ResourceApprovalPoliciesPerEnvironment           ResourceLimit = "approvalPoliciesPerEnvironment"
	ResourceProjectTemplatesPerOrg                   ResourceLimit = "projectTemplatesPerOrg"
	ResourceSecretValidationRulesPerEnvironment      ResourceLimit = "secretValidationRulesPerEnvironment"
	ResourceFoldersPerEnvironment                    ResourceLimit = "foldersPerEnvironment"
	ResourcePamFoldersPerOrg                         ResourceLimit = "pamFoldersPerOrg"
	ResourcePamAccountsPerFolder                     ResourceLimit = "pamAccountsPerFolder"
	ResourcePamAccountTemplatesPerOrg                ResourceLimit = "pamAccountTemplatesPerOrg"
	ResourcePamDiscoverySourcesPerOrg                ResourceLimit = "pamDiscoverySourcesPerOrg"
	ResourcePamMembersPerFolder                      ResourceLimit = "pamMembersPerFolder"
	ResourcePamMembersPerAccount                     ResourceLimit = "pamMembersPerAccount"
	ResourcePamPendingAccessRequestsPerUser          ResourceLimit = "pamPendingAccessRequestsPerUser"
	ResourcePamPostgresRecordingStorageGbPerOrg      ResourceLimit = "pamPostgresRecordingStorageGbPerOrg"
	ResourcePamActivePostgresRecordingSessionsPerOrg ResourceLimit = "pamActivePostgresRecordingSessionsPerOrg"
	ResourcePamDiscoveredAccountsPerSource           ResourceLimit = "pamDiscoveredAccountsPerSource"
	ResourcePamDependenciesPerAccount                ResourceLimit = "pamDependenciesPerAccount"
	ResourcePamCliSessionsPerUser                    ResourceLimit = "pamCliSessionsPerUser"
	ResourceSubOrgsPerOrg                            ResourceLimit = "subOrgsPerOrg"
	ResourceUniversalAuthClientSecretsPerIdentity    ResourceLimit = "universalAuthClientSecretsPerIdentity"
	ResourceTokenAuthTokensPerIdentity               ResourceLimit = "tokenAuthTokensPerIdentity"
	ResourceGroupsPerOrg                             ResourceLimit = "groupsPerOrg"
	ResourceOrgRolesPerOrg                           ResourceLimit = "orgRolesPerOrg"
	ResourceProjectRolesPerProject                   ResourceLimit = "projectRolesPerProject"
	ResourcePrivilegesPerMembership                  ResourceLimit = "privilegesPerMembership"
	ResourceGroupMembershipsPerProject               ResourceLimit = "groupMembershipsPerProject"
	ResourceScimTokensPerOrg                         ResourceLimit = "scimTokensPerOrg"
	ResourceLdapGroupMapsPerConfig                   ResourceLimit = "ldapGroupMapsPerConfig"
	ResourceEmailDomainsPerOrg                       ResourceLimit = "emailDomainsPerOrg"
	ResourceOauthClientsPerOrg                       ResourceLimit = "oauthClientsPerOrg"
	ResourceWorkflowIntegrationsPerOrg               ResourceLimit = "workflowIntegrationsPerOrg"
	ResourceIncidentContactsPerOrg                   ResourceLimit = "incidentContactsPerOrg"
	ResourceIdentityAuthTemplatesPerOrg              ResourceLimit = "identityAuthTemplatesPerOrg"
	ResourceExternalKmsPerOrg                        ResourceLimit = "externalKmsPerOrg"
	ResourceAppConnectionsPerOrg                     ResourceLimit = "appConnectionsPerOrg"
	ResourceGatewaysPerOrg                           ResourceLimit = "gatewaysPerOrg"
	ResourceGatewayPoolsPerOrg                       ResourceLimit = "gatewayPoolsPerOrg"
	ResourceRelaysPerOrg                             ResourceLimit = "relaysPerOrg"
	ResourceTrustedIpsPerProject                     ResourceLimit = "trustedIpsPerProject"
	ResourceAlertsPerScope                           ResourceLimit = "alertsPerScope"
	ResourcePkiApplicationsPerOrg                    ResourceLimit = "pkiApplicationsPerOrg"
	ResourcePkiCertificateProfilesPerOrg             ResourceLimit = "pkiCertificateProfilesPerOrg"
	ResourcePkiCertificatePoliciesPerOrg             ResourceLimit = "pkiCertificatePoliciesPerOrg"
	ResourcePkiSyncsPerOrg                           ResourceLimit = "pkiSyncsPerOrg"
	ResourcePkiSignersPerOrg                         ResourceLimit = "pkiSignersPerOrg"
	ResourcePkiDiscoveryJobsPerOrg                   ResourceLimit = "pkiDiscoveryJobsPerOrg"
	ResourcePkiApprovalPoliciesPerOrg                ResourceLimit = "pkiApprovalPoliciesPerOrg"
	ResourcePkiMembersPerApplication                 ResourceLimit = "pkiMembersPerApplication"
	ResourcePkiPendingCertificateRequestsPerOrg      ResourceLimit = "pkiPendingCertificateRequestsPerOrg"
	ResourcePkiCertificatesPerApplication            ResourceLimit = "pkiCertificatesPerApplication"
)

var planLimitByResource = map[ResourceLimit]PlanLimit{
	ResourceProjectsPerOrg:                           LimitSecretsProjectsPerOrg,
	ResourceTagsPerProject:                           LimitSecretsTagsPerProject,
	ResourceImportsPerFolder:                         LimitSecretsImportsPerFolder,
	ResourceSecretSyncsPerProject:                    LimitSecretsSyncsPerProject,
	ResourceSecretRotationsPerProject:                LimitSecretsRotationsPerProject,
	ResourceWebhooksPerProject:                       LimitSecretsWebhooksPerProject,
	ResourceServiceTokensPerProject:                  LimitSecretsServiceTokensPerProject,
	ResourceIntegrationAuthsPerProject:               LimitSecretsIntegrationAuthsPerProject,
	ResourceApprovalPoliciesPerEnvironment:           LimitSecretsApprovalPoliciesPerEnvironment,
	ResourceProjectTemplatesPerOrg:                   LimitSecretsProjectTemplatesPerOrg,
	ResourceSecretValidationRulesPerEnvironment:      LimitSecretsValidationRulesPerEnvironment,
	ResourceFoldersPerEnvironment:                    LimitSecretsFoldersPerEnvironment,
	ResourcePamFoldersPerOrg:                         LimitPamFoldersPerOrg,
	ResourcePamAccountsPerFolder:                     LimitPamAccountsPerFolder,
	ResourcePamAccountTemplatesPerOrg:                LimitPamAccountTemplatesPerOrg,
	ResourcePamDiscoverySourcesPerOrg:                LimitPamDiscoverySourcesPerOrg,
	ResourcePamMembersPerFolder:                      LimitPamMembersPerFolder,
	ResourcePamMembersPerAccount:                     LimitPamMembersPerAccount,
	ResourcePamPendingAccessRequestsPerUser:          LimitPamPendingAccessRequestsPerUser,
	ResourcePamPostgresRecordingStorageGbPerOrg:      LimitPamPostgresRecordingStorageGbPerOrg,
	ResourcePamActivePostgresRecordingSessionsPerOrg: LimitPamActivePostgresRecordingSessionsPerOrg,
	ResourcePamDiscoveredAccountsPerSource:           LimitPamDiscoveredAccountsPerSource,
	ResourcePamDependenciesPerAccount:                LimitPamDependenciesPerAccount,
	ResourcePamCliSessionsPerUser:                    LimitPamCliSessionsPerUser,
	ResourceSubOrgsPerOrg:                            LimitPlatformSubOrgsPerOrg,
	ResourceUniversalAuthClientSecretsPerIdentity:    LimitPlatformUniversalAuthClientSecretsPerIdentity,
	ResourceTokenAuthTokensPerIdentity:               LimitPlatformTokenAuthTokensPerIdentity,
	ResourceGroupsPerOrg:                             LimitPlatformGroupsPerOrg,
	ResourceOrgRolesPerOrg:                           LimitPlatformOrgRolesPerOrg,
	ResourceProjectRolesPerProject:                   LimitPlatformProjectRolesPerProject,
	ResourcePrivilegesPerMembership:                  LimitPlatformPrivilegesPerMembership,
	ResourceGroupMembershipsPerProject:               LimitPlatformGroupMembershipsPerProject,
	ResourceScimTokensPerOrg:                         LimitPlatformScimTokensPerOrg,
	ResourceLdapGroupMapsPerConfig:                   LimitPlatformLdapGroupMapsPerConfig,
	ResourceEmailDomainsPerOrg:                       LimitPlatformEmailDomainsPerOrg,
	ResourceOauthClientsPerOrg:                       LimitPlatformOauthClientsPerOrg,
	ResourceWorkflowIntegrationsPerOrg:               LimitPlatformWorkflowIntegrationsPerOrg,
	ResourceIncidentContactsPerOrg:                   LimitPlatformIncidentContactsPerOrg,
	ResourceIdentityAuthTemplatesPerOrg:              LimitPlatformIdentityAuthTemplatesPerOrg,
	ResourceExternalKmsPerOrg:                        LimitPlatformExternalKmsPerOrg,
	ResourceAppConnectionsPerOrg:                     LimitPlatformAppConnectionsPerOrg,
	ResourceGatewaysPerOrg:                           LimitPlatformGatewaysPerOrg,
	ResourceGatewayPoolsPerOrg:                       LimitPlatformGatewayPoolsPerOrg,
	ResourceRelaysPerOrg:                             LimitPlatformRelaysPerOrg,
	ResourceTrustedIpsPerProject:                     LimitPlatformTrustedIpsPerProject,
	ResourceAlertsPerScope:                           LimitPlatformAlertsPerScope,
	ResourcePkiApplicationsPerOrg:                    LimitPkiApplicationsPerOrg,
	ResourcePkiCertificateProfilesPerOrg:             LimitPkiCertificateProfilesPerOrg,
	ResourcePkiCertificatePoliciesPerOrg:             LimitPkiCertificatePoliciesPerOrg,
	ResourcePkiSyncsPerOrg:                           LimitPkiSyncsPerOrg,
	ResourcePkiSignersPerOrg:                         LimitPkiSignersPerOrg,
	ResourcePkiDiscoveryJobsPerOrg:                   LimitPkiDiscoveryJobsPerOrg,
	ResourcePkiApprovalPoliciesPerOrg:                LimitPkiApprovalPoliciesPerOrg,
	ResourcePkiMembersPerApplication:                 LimitPkiMembersPerApplication,
	ResourcePkiPendingCertificateRequestsPerOrg:      LimitPkiPendingCertificateRequestsPerOrg,
	ResourcePkiCertificatesPerApplication:            LimitPkiCertificatesPerApplication,
}
