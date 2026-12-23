import { Knex as KnexOriginal } from "knex";

import {
  TableName,
  TAccessApprovalPolicies,
  TAccessApprovalPoliciesApprovers,
  TAccessApprovalPoliciesApproversInsert,
  TAccessApprovalPoliciesApproversUpdate,
  TAccessApprovalPoliciesBypassers,
  TAccessApprovalPoliciesBypassersInsert,
  TAccessApprovalPoliciesBypassersUpdate,
  TAccessApprovalPoliciesInsert,
  TAccessApprovalPoliciesUpdate,
  TAccessApprovalRequests,
  TAccessApprovalRequestsInsert,
  TAccessApprovalRequestsReviewers,
  TAccessApprovalRequestsReviewersInsert,
  TAccessApprovalRequestsReviewersUpdate,
  TAccessApprovalRequestsUpdate,
  TAdditionalPrivileges,
  TAdditionalPrivilegesInsert,
  TAdditionalPrivilegesUpdate,
  TAgentVaultAccessBundles,
  TAgentVaultAccessBundlesInsert,
  TAgentVaultAccessBundleServices,
  TAgentVaultAccessBundleServicesInsert,
  TAgentVaultAccessBundleServicesUpdate,
  TAgentVaultAccessBundleSkills,
  TAgentVaultAccessBundleSkillsInsert,
  TAgentVaultAccessBundleSkillsUpdate,
  TAgentVaultAccessBundlesUpdate,
  TAgentVaultAllowedAppConfigs,
  TAgentVaultAllowedAppConfigsInsert,
  TAgentVaultAllowedAppConfigsUpdate,
  TAgentVaultDelegations,
  TAgentVaultDelegationsInsert,
  TAgentVaultDelegationSubjects,
  TAgentVaultDelegationSubjectsInsert,
  TAgentVaultDelegationSubjectsUpdate,
  TAgentVaultDelegationsUpdate,
  TAgentVaultPersonalValueReferences,
  TAgentVaultPersonalValueReferencesInsert,
  TAgentVaultPersonalValueReferencesUpdate,
  TAgentVaultPersonalValues,
  TAgentVaultPersonalValuesInsert,
  TAgentVaultPersonalValuesUpdate,
  TAgentVaultProxies,
  TAgentVaultProxiesInsert,
  TAgentVaultProxiesUpdate,
  TAgentVaultServiceCustomHeaders,
  TAgentVaultServiceCustomHeadersInsert,
  TAgentVaultServiceCustomHeadersUpdate,
  TAgentVaultServices,
  TAgentVaultServicesInsert,
  TAgentVaultServiceSubstitutions,
  TAgentVaultServiceSubstitutionsInsert,
  TAgentVaultServiceSubstitutionsUpdate,
  TAgentVaultServicesUpdate,
  TAgentVaultServiceVariableReferences,
  TAgentVaultServiceVariableReferencesInsert,
  TAgentVaultServiceVariableReferencesUpdate,
  TAgentVaultSessionAccessBundles,
  TAgentVaultSessionAccessBundlesInsert,
  TAgentVaultSessionAccessBundlesUpdate,
  TAgentVaultSessionInlineServices,
  TAgentVaultSessionInlineServicesInsert,
  TAgentVaultSessionInlineServicesUpdate,
  TAgentVaultSessionServices,
  TAgentVaultSessionServicesInsert,
  TAgentVaultSessionServicesUpdate,
  TAgentVaultSessionSkills,
  TAgentVaultSessionSkillsInsert,
  TAgentVaultSessionSkillsUpdate,
  TAgentVaultSessionLogConfigs,
  TAgentVaultSessionLogConfigsInsert,
  TAgentVaultSessionLogConfigsUpdate,
  TAgentVaultSessions,
  TAgentVaultSessionsInsert,
  TAgentVaultSessionsUpdate,
  TAgentVaultSessionStats,
  TAgentVaultSessionStatsInsert,
  TAgentVaultSessionStatsUpdate,
  TAgentVaultHooks,
  TAgentVaultHooksInsert,
  TAgentVaultHooksUpdate,
  TAgentVaultSkills,
  TAgentVaultSkillsInsert,
  TAgentVaultSkillsUpdate,
  TAgentVaultSkillVersions,
  TAgentVaultSkillVersionsInsert,
  TAgentVaultSkillVersionsUpdate,
  TAgentVaultVariables,
  TAgentVaultVariablesInsert,
  TAgentVaultVariablesUpdate,
  TAlertChannelMemberships,
  TAlertChannelMembershipsInsert,
  TAlertChannelMembershipsUpdate,
  TAlertChannelRecipients,
  TAlertChannelRecipientsInsert,
  TAlertChannelRecipientsUpdate,
  TAlertChannels,
  TAlertChannelsInsert,
  TAlertChannelsUpdate,
  TAlertHistory,
  TAlertHistoryInsert,
  TAlertHistoryTarget,
  TAlertHistoryTargetInsert,
  TAlertHistoryTargetUpdate,
  TAlertHistoryUpdate,
  TAlertSlackMessages,
  TAlertSlackMessagesInsert,
  TAlertSlackMessagesUpdate,
  TApprovalRequestSlackMessages,
  TApprovalRequestSlackMessagesInsert,
  TApprovalRequestSlackMessagesUpdate,
  TPamAccessRequestSlackMessages,
  TPamAccessRequestSlackMessagesInsert,
  TPamAccessRequestSlackMessagesUpdate,
  TAlerts,
  TAlertsInsert,
  TAlertsUpdate,
  TAppConnectionCredentialRotations,
  TAppConnectionCredentialRotationsInsert,
  TAppConnectionCredentialRotationsUpdate,
  TAppConnections,
  TAppConnectionsInsert,
  TAppConnectionsUpdate,
  TApprovalPolicies,
  TApprovalPoliciesInsert,
  TApprovalPoliciesUpdate,
  TApprovalPolicyAutoApprovalConditionContexts,
  TApprovalPolicyAutoApprovalConditionContextsInsert,
  TApprovalPolicyAutoApprovalConditionContextsUpdate,
  TApprovalPolicyAutoApprovalConditions,
  TApprovalPolicyAutoApprovalConditionsInsert,
  TApprovalPolicyAutoApprovalConditionsUpdate,
  TApprovalPolicyAutoApprovalInputs,
  TApprovalPolicyAutoApprovalInputsInsert,
  TApprovalPolicyAutoApprovalInputsUpdate,
  TApprovalPolicyAutoApprovalRules,
  TApprovalPolicyAutoApprovalRulesInsert,
  TApprovalPolicyAutoApprovalRulesUpdate,
  TApprovalPolicyBypassers,
  TApprovalPolicyBypassersInsert,
  TApprovalPolicyBypassersUpdate,
  TApprovalPolicySecretEnvironments,
  TApprovalPolicySecretEnvironmentsInsert,
  TApprovalPolicySecretEnvironmentsUpdate,
  TApprovalPolicyStepApprovers,
  TApprovalPolicyStepApproversInsert,
  TApprovalPolicyStepApproversUpdate,
  TApprovalPolicySteps,
  TApprovalPolicyStepsInsert,
  TApprovalPolicyStepsUpdate,
  TApprovalRequestApprovals,
  TApprovalRequestApprovalsInsert,
  TApprovalRequestApprovalsUpdate,
  TApprovalRequestGrants,
  TApprovalRequestGrantsInsert,
  TApprovalRequestGrantsUpdate,
  TApprovalRequests,
  TApprovalRequestsInsert,
  TApprovalRequestStepEligibleApprovers,
  TApprovalRequestStepEligibleApproversInsert,
  TApprovalRequestStepEligibleApproversUpdate,
  TApprovalRequestSteps,
  TApprovalRequestStepsInsert,
  TApprovalRequestStepsUpdate,
  TApprovalRequestsUpdate,
  TAuditLogs,
  TAuditLogSettings,
  TAuditLogSettingsInsert,
  TAuditLogSettingsUpdate,
  TAuditLogsInsert,
  TAuditLogStreams,
  TAuditLogStreamsInsert,
  TAuditLogStreamsUpdate,
  TAuditLogsUpdate,
  TAuditReports,
  TAuditReportsInsert,
  TAuditReportsUpdate,
  TAuthTokens,
  TAuthTokenSessions,
  TAuthTokenSessionsInsert,
  TAuthTokenSessionsUpdate,
  TAuthTokensInsert,
  TAuthTokensUpdate,
  TBackupPrivateKey,
  TBackupPrivateKeyInsert,
  TBackupPrivateKeyUpdate,
  TCaSigningConfigs,
  TCaSigningConfigsInsert,
  TCaSigningConfigsUpdate,
  TCertificateAuthorities,
  TCertificateAuthoritiesInsert,
  TCertificateAuthoritiesUpdate,
  TCertificateAuthorityCerts,
  TCertificateAuthorityCertsInsert,
  TCertificateAuthorityCertsUpdate,
  TCertificateAuthorityCrl,
  TCertificateAuthorityCrlInsert,
  TCertificateAuthorityCrlUpdate,
  TCertificateAuthorityCrossSignedCerts,
  TCertificateAuthorityCrossSignedCertsInsert,
  TCertificateAuthorityCrossSignedCertsUpdate,
  TCertificateAuthoritySecret,
  TCertificateAuthoritySecretInsert,
  TCertificateAuthoritySecretUpdate,
  TCertificateBodies,
  TCertificateBodiesInsert,
  TCertificateBodiesUpdate,
  TCertificateCleanupConfigs,
  TCertificateCleanupConfigsInsert,
  TCertificateCleanupConfigsUpdate,
  TCertificateInventoryViews,
  TCertificateInventoryViewsInsert,
  TCertificateInventoryViewsUpdate,
  TCertificates,
  TCertificateSecrets,
  TCertificateSecretsInsert,
  TCertificateSecretsUpdate,
  TCertificatesInsert,
  TCertificatesUpdate,
  TCertificateSyncs,
  TCertificateSyncsInsert,
  TCertificateSyncsUpdate,
  TCertificateTemplateEstConfigs,
  TCertificateTemplateEstConfigsInsert,
  TCertificateTemplateEstConfigsUpdate,
  TCertificateTemplates,
  TCertificateTemplatesInsert,
  TCertificateTemplatesUpdate,
  TDelegatedApprovalPolicies,
  TDelegatedApprovalPoliciesInsert,
  TDelegatedApprovalPoliciesUpdate,
  TDelegatedApprovalRequests,
  TDelegatedApprovalRequestsInsert,
  TDelegatedApprovalRequestsUpdate,
  TDynamicSecretLeases,
  TDynamicSecretLeasesInsert,
  TDynamicSecretLeasesUpdate,
  TDynamicSecrets,
  TDynamicSecretsInsert,
  TDynamicSecretsUpdate,
  TExternalCertificateAuthorities,
  TExternalCertificateAuthoritiesInsert,
  TExternalCertificateAuthoritiesUpdate,
  TExternalGroupOrgRoleMappings,
  TExternalGroupOrgRoleMappingsInsert,
  TExternalGroupOrgRoleMappingsUpdate,
  TExternalKms,
  TExternalKmsInsert,
  TExternalKmsUpdate,
  TExternalMigrationConfigs,
  TExternalMigrationConfigsInsert,
  TExternalMigrationConfigsUpdate,
  TFolderCheckpointResources,
  TFolderCheckpointResourcesInsert,
  TFolderCheckpointResourcesUpdate,
  TFolderCheckpoints,
  TFolderCheckpointsInsert,
  TFolderCheckpointsUpdate,
  TFolderCommitChanges,
  TFolderCommitChangesInsert,
  TFolderCommitChangesUpdate,
  TFolderCommits,
  TFolderCommitsInsert,
  TFolderCommitsUpdate,
  TFolderTreeCheckpointResources,
  TFolderTreeCheckpointResourcesInsert,
  TFolderTreeCheckpointResourcesUpdate,
  TFolderTreeCheckpoints,
  TFolderTreeCheckpointsInsert,
  TFolderTreeCheckpointsUpdate,
  TGatewayPoolMemberships,
  TGatewayPoolMembershipsInsert,
  TGatewayPoolMembershipsUpdate,
  TGatewayPools,
  TGatewayPoolsInsert,
  TGatewayPoolsUpdate,
  TGateways,
  TGatewaysInsert,
  TGatewaysUpdate,
  TGatewaysV2,
  TGatewaysV2Insert,
  TGatewaysV2Update,
  TGitAppInstallSessions,
  TGitAppInstallSessionsInsert,
  TGitAppInstallSessionsUpdate,
  TGitAppOrg,
  TGitAppOrgInsert,
  TGitAppOrgUpdate,
  TGithubAppConnections,
  TGithubAppConnectionsInsert,
  TGithubAppConnectionsUpdate,
  TGithubApps,
  TGithubAppsInsert,
  TGithubAppsUpdate,
  TGithubOrgSyncConfigs,
  TGithubOrgSyncConfigsInsert,
  TGithubOrgSyncConfigsUpdate,
  TGroups,
  TGroupsInsert,
  TGroupsUpdate,
  THoneyTokenConfigs,
  THoneyTokenConfigsInsert,
  THoneyTokenConfigsUpdate,
  THoneyTokenEvents,
  THoneyTokenEventsInsert,
  THoneyTokenEventsUpdate,
  THoneyTokens,
  THoneyTokenSecretMappings,
  THoneyTokenSecretMappingsInsert,
  THoneyTokenSecretMappingsUpdate,
  THoneyTokensInsert,
  THoneyTokensUpdate,
  THsmConnectors,
  THsmConnectorsInsert,
  THsmConnectorsUpdate,
  TIdentities,
  TIdentitiesInsert,
  TIdentitiesUpdate,
  TIdentityAccessTokens,
  TIdentityAccessTokensInsert,
  TIdentityAccessTokensUpdate,
  TIdentityAlicloudAuths,
  TIdentityAlicloudAuthsInsert,
  TIdentityAlicloudAuthsUpdate,
  TIdentityAwsAuths,
  TIdentityAwsAuthsInsert,
  TIdentityAwsAuthsUpdate,
  TIdentityAzureAuths,
  TIdentityAzureAuthsInsert,
  TIdentityAzureAuthsUpdate,
  TIdentityGcpAuths,
  TIdentityGcpAuthsInsert,
  TIdentityGcpAuthsUpdate,
  TIdentityGroupMembership,
  TIdentityGroupMembershipInsert,
  TIdentityGroupMembershipUpdate,
  TIdentityJwtAuths,
  TIdentityJwtAuthsInsert,
  TIdentityJwtAuthsUpdate,
  TIdentityKubernetesAuths,
  TIdentityKubernetesAuthsInsert,
  TIdentityKubernetesAuthsUpdate,
  TIdentityMetadata,
  TIdentityMetadataInsert,
  TIdentityMetadataUpdate,
  TIdentityOciAuths,
  TIdentityOciAuthsInsert,
  TIdentityOciAuthsUpdate,
  TIdentityOidcAuths,
  TIdentityOidcAuthsInsert,
  TIdentityOidcAuthsUpdate,
  TIdentityTlsCertAuths,
  TIdentityTlsCertAuthsInsert,
  TIdentityTlsCertAuthsUpdate,
  TIdentityTokenAuths,
  TIdentityTokenAuthsInsert,
  TIdentityTokenAuthsUpdate,
  TIdentityUaClientSecrets,
  TIdentityUaClientSecretsInsert,
  TIdentityUaClientSecretsUpdate,
  TIdentityUniversalAuths,
  TIdentityUniversalAuthsInsert,
  TIdentityUniversalAuthsUpdate,
  TIncidentContacts,
  TIncidentContactsInsert,
  TIncidentContactsUpdate,
  TInstanceRelayConfig,
  TInstanceRelayConfigInsert,
  TInstanceRelayConfigUpdate,
  TIntegrationAuths,
  TIntegrationAuthsInsert,
  TIntegrationAuthsUpdate,
  TIntegrations,
  TIntegrationsInsert,
  TIntegrationsUpdate,
  TInternalCertificateAuthorities,
  TInternalCertificateAuthoritiesInsert,
  TInternalCertificateAuthoritiesUpdate,
  TInternalKms,
  TInternalKmsInsert,
  TInternalKmsKeyVersion,
  TInternalKmsKeyVersionInsert,
  TInternalKmsKeyVersionUpdate,
  TInternalKmsUpdate,
  TKeyValueStore,
  TKeyValueStoreInsert,
  TKeyValueStoreUpdate,
  TKmipClientCertificates,
  TKmipClientCertificatesInsert,
  TKmipClientCertificatesUpdate,
  TKmipClients,
  TKmipClientsInsert,
  TKmipClientsUpdate,
  TKmipOrgConfigs,
  TKmipOrgConfigsInsert,
  TKmipOrgConfigsUpdate,
  TKmipOrgServerCertificates,
  TKmipOrgServerCertificatesInsert,
  TKmipOrgServerCertificatesUpdate,
  TKmipServers,
  TKmipServersInsert,
  TKmipServersUpdate,
  TKmsKekHistory,
  TKmsKekHistoryInsert,
  TKmsKekHistoryUpdate,
  TKmsKeys,
  TKmsKeysInsert,
  TKmsKeysUpdate,
  TKmsKeyVersions,
  TKmsKeyVersionsInsert,
  TKmsKeyVersionsUpdate,
  TKmsLegacyEncryptionKeys,
  TKmsLegacyEncryptionKeysInsert,
  TKmsLegacyEncryptionKeysUpdate,
  TKmsRootConfig,
  TKmsRootConfigInsert,
  TKmsRootConfigUpdate,
  TLdapConfigs,
  TLdapConfigsInsert,
  TLdapConfigsUpdate,
  TLdapGroupMaps,
  TLdapGroupMapsInsert,
  TLdapGroupMapsUpdate,
  TMembershipRoles,
  TMembershipRolesInsert,
  TMembershipRolesUpdate,
  TMemberships,
  TMembershipsInsert,
  TMembershipsUpdate,
  TOauthAuthorizations,
  TOauthAuthorizationsInsert,
  TOauthAuthorizationsUpdate,
  TOauthClients,
  TOauthClientsInsert,
  TOauthClientsUpdate,
  TOidcConfigs,
  TOidcConfigsInsert,
  TOidcConfigsUpdate,
  TOrgAgentProxyConfig,
  TOrgAgentProxyConfigInsert,
  TOrgAgentProxyConfigUpdate,
  TOrganizationAssets,
  TOrganizationAssetsInsert,
  TOrganizationAssetsUpdate,
  TOrganizations,
  TOrganizationsInsert,
  TOrganizationsUpdate,
  TOrgBots,
  TOrgBotsInsert,
  TOrgBotsUpdate,
  TOrgGatewayConfig,
  TOrgGatewayConfigInsert,
  TOrgGatewayConfigUpdate,
  TOrgGatewayConfigV2,
  TOrgGatewayConfigV2Insert,
  TOrgGatewayConfigV2Update,
  TOrgRelayConfig,
  TOrgRelayConfigInsert,
  TOrgRelayConfigUpdate,
  TPkiAcmeAccounts,
  TPkiAcmeAccountsInsert,
  TPkiAcmeAccountsUpdate,
  TPkiAcmeAuths,
  TPkiAcmeAuthsInsert,
  TPkiAcmeAuthsUpdate,
  TPkiAcmeChallenges,
  TPkiAcmeChallengesInsert,
  TPkiAcmeChallengesUpdate,
  TPkiAcmeEnrollmentConfigs,
  TPkiAcmeEnrollmentConfigsInsert,
  TPkiAcmeEnrollmentConfigsUpdate,
  TPkiAcmeOrderAuths,
  TPkiAcmeOrderAuthsInsert,
  TPkiAcmeOrderAuthsUpdate,
  TPkiAcmeOrders,
  TPkiAcmeOrdersInsert,
  TPkiAcmeOrdersUpdate,
  TPkiAlertChannels,
  TPkiAlertChannelsInsert,
  TPkiAlertChannelsUpdate,
  TPkiAlertHistory,
  TPkiAlertHistoryCertificate,
  TPkiAlertHistoryCertificateInsert,
  TPkiAlertHistoryCertificateUpdate,
  TPkiAlertHistoryInsert,
  TPkiAlertHistoryUpdate,
  TPkiAlerts,
  TPkiAlertsInsert,
  TPkiAlertsUpdate,
  TPkiAlertsV2,
  TPkiAlertsV2Insert,
  TPkiAlertsV2Update,
  TPkiApiEnrollmentConfigs,
  TPkiApiEnrollmentConfigsInsert,
  TPkiApiEnrollmentConfigsUpdate,
  TPkiApplicationProfiles,
  TPkiApplicationProfilesInsert,
  TPkiApplicationProfilesUpdate,
  TPkiApplications,
  TPkiApplicationsInsert,
  TPkiApplicationsUpdate,
  TPkiCertificateInstallationCerts,
  TPkiCertificateInstallationCertsInsert,
  TPkiCertificateInstallationCertsUpdate,
  TPkiCertificateInstallations,
  TPkiCertificateInstallationsInsert,
  TPkiCertificateInstallationsUpdate,
  TPkiCertificatePolicies,
  TPkiCertificatePoliciesInsert,
  TPkiCertificatePoliciesUpdate,
  TPkiCertificateProfiles,
  TPkiCertificateProfilesInsert,
  TPkiCertificateProfilesUpdate,
  TPkiCertificateTemplatesV2,
  TPkiCertificateTemplatesV2Insert,
  TPkiCertificateTemplatesV2Update,
  TPkiCollectionItems,
  TPkiCollectionItemsInsert,
  TPkiCollectionItemsUpdate,
  TPkiCollections,
  TPkiCollectionsInsert,
  TPkiCollectionsUpdate,
  TPkiDiscoveryConfigs,
  TPkiDiscoveryConfigsInsert,
  TPkiDiscoveryConfigsUpdate,
  TPkiDiscoveryInstallations,
  TPkiDiscoveryInstallationsInsert,
  TPkiDiscoveryInstallationsUpdate,
  TPkiDiscoveryScanHistory,
  TPkiDiscoveryScanHistoryInsert,
  TPkiDiscoveryScanHistoryUpdate,
  TPkiEstEnrollmentConfigs,
  TPkiEstEnrollmentConfigsInsert,
  TPkiEstEnrollmentConfigsUpdate,
  TPkiMicrosoftAutoenrollmentConfigs,
  TPkiMicrosoftAutoenrollmentConfigsInsert,
  TPkiMicrosoftAutoenrollmentConfigsUpdate,
  TPkiMicrosoftAutoenrollmentRequests,
  TPkiMicrosoftAutoenrollmentRequestsInsert,
  TPkiMicrosoftAutoenrollmentRequestsUpdate,
  TPkiScepDynamicChallenges,
  TPkiScepDynamicChallengesInsert,
  TPkiScepDynamicChallengesUpdate,
  TPkiScepEnrollmentConfigs,
  TPkiScepEnrollmentConfigsInsert,
  TPkiScepEnrollmentConfigsUpdate,
  TPkiScepTransactions,
  TPkiScepTransactionsInsert,
  TPkiScepTransactionsUpdate,
  TPkiSignerCertificateIssuanceJobs,
  TPkiSignerCertificateIssuanceJobsInsert,
  TPkiSignerCertificateIssuanceJobsUpdate,
  TPkiSignerCertificateRevocations,
  TPkiSignerCertificateRevocationsInsert,
  TPkiSignerCertificateRevocationsUpdate,
  TPkiSigners,
  TPkiSignersInsert,
  TPkiSignersUpdate,
  TPkiSigningOperations,
  TPkiSigningOperationsInsert,
  TPkiSigningOperationsUpdate,
  TPkiSubscribers,
  TPkiSubscribersInsert,
  TPkiSubscribersUpdate,
  TPkiSyncs,
  TPkiSyncsInsert,
  TPkiSyncsUpdate,
  TProjectAccessRequests,
  TProjectAccessRequestsInsert,
  TProjectAccessRequestsUpdate,
  TProjectBots,
  TProjectBotsInsert,
  TProjectBotsUpdate,
  TProjectEnvironments,
  TProjectEnvironmentsInsert,
  TProjectEnvironmentsUpdate,
  TProjectFolderGrants,
  TProjectFolderGrantsInsert,
  TProjectFolderGrantsUpdate,
  TProjectGateways,
  TProjectGatewaysInsert,
  TProjectGatewaysUpdate,
  TProjectKeys,
  TProjectKeysInsert,
  TProjectKeysUpdate,
  TProjects,
  TProjectsInsert,
  TProjectSlackConfigs,
  TProjectSlackConfigsInsert,
  TProjectSlackConfigsUpdate,
  TProjectSplitBackfillIds,
  TProjectSplitBackfillIdsInsert,
  TProjectSplitBackfillIdsUpdate,
  TProjectsUpdate,
  TProjectTemplateGroupMemberships,
  TProjectTemplateGroupMembershipsInsert,
  TProjectTemplateGroupMembershipsUpdate,
  TProjectTemplateIdentityMemberships,
  TProjectTemplateIdentityMembershipsInsert,
  TProjectTemplateIdentityMembershipsUpdate,
  TProjectTemplates,
  TProjectTemplatesInsert,
  TProjectTemplatesUpdate,
  TProjectTemplateUserMemberships,
  TProjectTemplateUserMembershipsInsert,
  TProjectTemplateUserMembershipsUpdate,
  TProxiedServiceCredentials,
  TProxiedServiceCredentialsInsert,
  TProxiedServiceCredentialsUpdate,
  TProxiedServices,
  TProxiedServicesInsert,
  TProxiedServicesUpdate,
  TRelays,
  TRelaysInsert,
  TRelaysUpdate,
  TResourceAuthMethods,
  TResourceAuthMethodsInsert,
  TResourceAuthMethodsUpdate,
  TResourceAwsAuths,
  TResourceAwsAuthsInsert,
  TResourceAwsAuthsUpdate,
  TResourceGcpAuths,
  TResourceGcpAuthsInsert,
  TResourceGcpAuthsUpdate,
  TResourceKubernetesAuths,
  TResourceKubernetesAuthsInsert,
  TResourceKubernetesAuthsUpdate,
  TResourceMetadata,
  TResourceMetadataInsert,
  TResourceMetadataUpdate,
  TResourceTokenAuths,
  TResourceTokenAuthsInsert,
  TResourceTokenAuthsUpdate,
  TRoles,
  TRolesInsert,
  TRolesUpdate,
  TSamlConfigs,
  TSamlConfigsInsert,
  TSamlConfigsUpdate,
  TScimEvents,
  TScimEventsInsert,
  TScimEventsUpdate,
  TScimTokens,
  TScimTokensInsert,
  TScimTokensUpdate,
  TSecretApprovalPolicies,
  TSecretApprovalPoliciesApprovers,
  TSecretApprovalPoliciesApproversInsert,
  TSecretApprovalPoliciesApproversUpdate,
  TSecretApprovalPoliciesBypassers,
  TSecretApprovalPoliciesBypassersInsert,
  TSecretApprovalPoliciesBypassersUpdate,
  TSecretApprovalPoliciesInsert,
  TSecretApprovalPoliciesUpdate,
  TSecretApprovalRequests,
  TSecretApprovalRequestSecretTags,
  TSecretApprovalRequestSecretTagsInsert,
  TSecretApprovalRequestSecretTagsUpdate,
  TSecretApprovalRequestSecretTagsV2,
  TSecretApprovalRequestSecretTagsV2Insert,
  TSecretApprovalRequestSecretTagsV2Update,
  TSecretApprovalRequestsInsert,
  TSecretApprovalRequestsReviewers,
  TSecretApprovalRequestsReviewersInsert,
  TSecretApprovalRequestsReviewersUpdate,
  TSecretApprovalRequestsSecrets,
  TSecretApprovalRequestsSecretsInsert,
  TSecretApprovalRequestsSecretsUpdate,
  TSecretApprovalRequestsSecretsV2,
  TSecretApprovalRequestsSecretsV2Insert,
  TSecretApprovalRequestsSecretsV2Update,
  TSecretApprovalRequestsUpdate,
  TSecretBlindIndexes,
  TSecretBlindIndexesInsert,
  TSecretBlindIndexesUpdate,
  TSecretChangeRequestImportVersions,
  TSecretChangeRequestImportVersionsInsert,
  TSecretChangeRequestImportVersionsUpdate,
  TSecretChangeRequests,
  TSecretChangeRequestsInsert,
  TSecretChangeRequestsUpdate,
  TSecretFolders,
  TSecretFoldersInsert,
  TSecretFoldersUpdate,
  TSecretFolderVersions,
  TSecretFolderVersionsInsert,
  TSecretFolderVersionsUpdate,
  TSecretImports,
  TSecretImportsInsert,
  TSecretImportsUpdate,
  TSecretImportVersions,
  TSecretImportVersionsInsert,
  TSecretImportVersionsUpdate,
  TSecretReadActivity,
  TSecretReadActivityInsert,
  TSecretReadActivityUpdate,
  TSecretReferences,
  TSecretReferencesInsert,
  TSecretReferencesUpdate,
  TSecretReferencesV2,
  TSecretReferencesV2Insert,
  TSecretReferencesV2Update,
  TSecretRotationsV2,
  TSecretRotationsV2Insert,
  TSecretRotationsV2Update,
  TSecretRotationV2SecretMappings,
  TSecretRotationV2SecretMappingsInsert,
  TSecretRotationV2SecretMappingsUpdate,
  TSecrets,
  TSecretScanningConfigs,
  TSecretScanningConfigsInsert,
  TSecretScanningConfigsUpdate,
  TSecretScanningDataSources,
  TSecretScanningDataSourcesInsert,
  TSecretScanningDataSourcesUpdate,
  TSecretScanningFindingLocations,
  TSecretScanningFindingLocationsInsert,
  TSecretScanningFindingLocationsUpdate,
  TSecretScanningFindings,
  TSecretScanningFindingsInsert,
  TSecretScanningFindingsUpdate,
  TSecretScanningGitRisks,
  TSecretScanningGitRisksInsert,
  TSecretScanningGitRisksUpdate,
  TSecretScanningResources,
  TSecretScanningResourcesInsert,
  TSecretScanningResourcesUpdate,
  TSecretScanningScans,
  TSecretScanningScansInsert,
  TSecretScanningScansUpdate,
  TSecretSharing,
  TSecretSharingInsert,
  TSecretSharingUpdate,
  TSecretsInsert,
  TSecretsUpdate,
  TSecretsV2,
  TSecretsV2Insert,
  TSecretsV2Update,
  TSecretSyncs,
  TSecretSyncsInsert,
  TSecretSyncsUpdate,
  TSecretTagJunction,
  TSecretTagJunctionInsert,
  TSecretTagJunctionUpdate,
  TSecretTags,
  TSecretTagsInsert,
  TSecretTagsUpdate,
  TSecretV2TagJunction,
  TSecretV2TagJunctionInsert,
  TSecretV2TagJunctionUpdate,
  TSecretVersions,
  TSecretVersionsInsert,
  TSecretVersionsUpdate,
  TSecretVersionsV2,
  TSecretVersionsV2Insert,
  TSecretVersionsV2Update,
  TSecretVersionTagJunction,
  TSecretVersionTagJunctionInsert,
  TSecretVersionTagJunctionUpdate,
  TSecretVersionV2TagJunction,
  TSecretVersionV2TagJunctionInsert,
  TSecretVersionV2TagJunctionUpdate,
  TServiceTokens,
  TServiceTokensInsert,
  TServiceTokensUpdate,
  TSignupOnboardingResponses,
  TSignupOnboardingResponsesInsert,
  TSignupOnboardingResponsesUpdate,
  TSlackIntegrations,
  TSlackIntegrationsInsert,
  TSlackIntegrationsUpdate,
  TSmtpOauthRefreshTokens,
  TSmtpOauthRefreshTokensInsert,
  TSmtpOauthRefreshTokensUpdate,
  TSuperAdmin,
  TSuperAdminInsert,
  TSuperAdminUpdate,
  TTotpConfigs,
  TTotpConfigsInsert,
  TTotpConfigsUpdate,
  TTrustedIps,
  TTrustedIpsInsert,
  TTrustedIpsUpdate,
  TUserActions,
  TUserActionsInsert,
  TUserActionsUpdate,
  TUserAliases,
  TUserAliasesInsert,
  TUserAliasesUpdate,
  TUserEncryptionKeys,
  TUserEncryptionKeysInsert,
  TUserEncryptionKeysUpdate,
  TUserGroupMembership,
  TUserGroupMembershipInsert,
  TUserGroupMembershipUpdate,
  TUserMfaRecoveryCodes,
  TUserMfaRecoveryCodesInsert,
  TUserMfaRecoveryCodesUpdate,
  TUsers,
  TUserSecretActivation,
  TUserSecretActivationInsert,
  TUserSecretActivationUpdate,
  TUsersInsert,
  TUsersUpdate,
  TWebauthnCredentials,
  TWebauthnCredentialsInsert,
  TWebauthnCredentialsUpdate,
  TWebhooks,
  TWebhooksInsert,
  TWebhooksUpdate,
  TWorkflowIntegrations,
  TWorkflowIntegrationsInsert,
  TWorkflowIntegrationsUpdate
} from "@app/db/schemas";
import {
  TAccessApprovalPoliciesEnvironments,
  TAccessApprovalPoliciesEnvironmentsInsert,
  TAccessApprovalPoliciesEnvironmentsUpdate
} from "@app/db/schemas/access-approval-policies-environments";
import {
  TCertificateRequests,
  TCertificateRequestsInsert,
  TCertificateRequestsUpdate
} from "@app/db/schemas/certificate-requests";
import { TEmailDomains, TEmailDomainsInsert, TEmailDomainsUpdate } from "@app/db/schemas/email-domains";
import {
  TIacProjectSettings,
  TIacProjectSettingsInsert,
  TIacProjectSettingsUpdate
} from "@app/db/schemas/iac-project-settings";
import { TIacRunJobs, TIacRunJobsInsert, TIacRunJobsUpdate } from "@app/db/schemas/iac-run-jobs";
import { TIacRunLogs, TIacRunLogsInsert, TIacRunLogsUpdate } from "@app/db/schemas/iac-run-logs";
import { TIacRuns, TIacRunsInsert, TIacRunsUpdate } from "@app/db/schemas/iac-runs";
import { TIacStacks, TIacStacksInsert, TIacStacksUpdate } from "@app/db/schemas/iac-stacks";
import {
  TIacStateVersions,
  TIacStateVersionsInsert,
  TIacStateVersionsUpdate
} from "@app/db/schemas/iac-state-versions";
import { TIacVariables, TIacVariablesInsert, TIacVariablesUpdate } from "@app/db/schemas/iac-variables";
import {
  TIacVcsConnections,
  TIacVcsConnectionsInsert,
  TIacVcsConnectionsUpdate
} from "@app/db/schemas/iac-vcs-connections";
import {
  TIdentityAuthTemplates,
  TIdentityAuthTemplatesInsert,
  TIdentityAuthTemplatesUpdate
} from "@app/db/schemas/identity-auth-templates";
import {
  TIdentityLdapAuths,
  TIdentityLdapAuthsInsert,
  TIdentityLdapAuthsUpdate
} from "@app/db/schemas/identity-ldap-auths";
import {
  TIdentitySpiffeAuths,
  TIdentitySpiffeAuthsInsert,
  TIdentitySpiffeAuthsUpdate
} from "@app/db/schemas/identity-spiffe-auths";
import {
  TMicrosoftTeamsIntegrations,
  TMicrosoftTeamsIntegrationsInsert,
  TMicrosoftTeamsIntegrationsUpdate
} from "@app/db/schemas/microsoft-teams-integrations";
import {
  TPamAccountDependencies,
  TPamAccountDependenciesInsert,
  TPamAccountDependenciesUpdate
} from "@app/db/schemas/pam-account-dependencies";
import {
  TPamAccountPolicies,
  TPamAccountPoliciesInsert,
  TPamAccountPoliciesUpdate
} from "@app/db/schemas/pam-account-policies";
import {
  TPamAccountTemplates,
  TPamAccountTemplatesInsert,
  TPamAccountTemplatesUpdate
} from "@app/db/schemas/pam-account-templates";
import { TPamAccounts, TPamAccountsInsert, TPamAccountsUpdate } from "@app/db/schemas/pam-accounts";
import {
  TPamDeviceVerifications,
  TPamDeviceVerificationsInsert,
  TPamDeviceVerificationsUpdate
} from "@app/db/schemas/pam-device-verifications";
import {
  TPamDiscoveredAccounts,
  TPamDiscoveredAccountsInsert,
  TPamDiscoveredAccountsUpdate
} from "@app/db/schemas/pam-discovered-accounts";
import {
  TPamDiscoverySourceRuns,
  TPamDiscoverySourceRunsInsert,
  TPamDiscoverySourceRunsUpdate
} from "@app/db/schemas/pam-discovery-source-runs";
import {
  TPamDiscoverySources,
  TPamDiscoverySourcesInsert,
  TPamDiscoverySourcesUpdate
} from "@app/db/schemas/pam-discovery-sources";
import { TPamDomains, TPamDomainsInsert, TPamDomainsUpdate } from "@app/db/schemas/pam-domains";
import {
  TPamFolderNotificationConfigs,
  TPamFolderNotificationConfigsInsert,
  TPamFolderNotificationConfigsUpdate
} from "@app/db/schemas/pam-folder-notification-configs";
import { TPamFolders, TPamFoldersInsert, TPamFoldersUpdate } from "@app/db/schemas/pam-folders";
import {
  TPamProjectRecordingConfigs,
  TPamProjectRecordingConfigsInsert,
  TPamProjectRecordingConfigsUpdate
} from "@app/db/schemas/pam-project-recording-configs";
import {
  TPamResourceFavorites,
  TPamResourceFavoritesInsert,
  TPamResourceFavoritesUpdate
} from "@app/db/schemas/pam-resource-favorites";
import {
  TPamResourceRotationRules,
  TPamResourceRotationRulesInsert,
  TPamResourceRotationRulesUpdate
} from "@app/db/schemas/pam-resource-rotation-rules";
import { TPamResources, TPamResourcesInsert, TPamResourcesUpdate } from "@app/db/schemas/pam-resources";
import {
  TPamSessionEventBatches,
  TPamSessionEventBatchesInsert,
  TPamSessionEventBatchesUpdate
} from "@app/db/schemas/pam-session-event-batches";
import {
  TPamSessionEventChunks,
  TPamSessionEventChunksInsert,
  TPamSessionEventChunksUpdate
} from "@app/db/schemas/pam-session-event-chunks";
import { TPamSessions, TPamSessionsInsert, TPamSessionsUpdate } from "@app/db/schemas/pam-sessions";
import {
  TProjectMicrosoftTeamsConfigs,
  TProjectMicrosoftTeamsConfigsInsert,
  TProjectMicrosoftTeamsConfigsUpdate
} from "@app/db/schemas/project-microsoft-teams-configs";
import { TReminders, TRemindersInsert, TRemindersUpdate } from "@app/db/schemas/reminders";
import {
  TRemindersRecipients,
  TRemindersRecipientsInsert,
  TRemindersRecipientsUpdate
} from "@app/db/schemas/reminders-recipients";
import {
  TSecretApprovalPoliciesEnvironments,
  TSecretApprovalPoliciesEnvironmentsInsert,
  TSecretApprovalPoliciesEnvironmentsUpdate
} from "@app/db/schemas/secret-approval-policies-environments";
import {
  TSecretReminderRecipients,
  TSecretReminderRecipientsInsert,
  TSecretReminderRecipientsUpdate
} from "@app/db/schemas/secret-reminder-recipients";
import {
  TSecretValidationRules,
  TSecretValidationRulesInsert,
  TSecretValidationRulesUpdate
} from "@app/db/schemas/secret-validation-rules";
import {
  TUserNotifications,
  TUserNotificationsInsert,
  TUserNotificationsUpdate
} from "@app/db/schemas/user-notifications";

declare module "knex" {
  namespace Knex {
    interface QueryInterface {
      primaryNode(): KnexOriginal;
      replicaNode(): KnexOriginal;
    }
  }
}

declare module "knex/types/tables" {
  interface Tables {
    [TableName.Users]: KnexOriginal.CompositeTableType<TUsers, TUsersInsert, TUsersUpdate>;
    [TableName.UserSecretActivation]: KnexOriginal.CompositeTableType<
      TUserSecretActivation,
      TUserSecretActivationInsert,
      TUserSecretActivationUpdate
    >;
    [TableName.Groups]: KnexOriginal.CompositeTableType<TGroups, TGroupsInsert, TGroupsUpdate>;
    [TableName.CertificateAuthority]: KnexOriginal.CompositeTableType<
      TCertificateAuthorities,
      TCertificateAuthoritiesInsert,
      TCertificateAuthoritiesUpdate
    >;
    [TableName.CertificateAuthorityCert]: KnexOriginal.CompositeTableType<
      TCertificateAuthorityCerts,
      TCertificateAuthorityCertsInsert,
      TCertificateAuthorityCertsUpdate
    >;
    [TableName.CertificateAuthoritySecret]: KnexOriginal.CompositeTableType<
      TCertificateAuthoritySecret,
      TCertificateAuthoritySecretInsert,
      TCertificateAuthoritySecretUpdate
    >;
    [TableName.CertificateAuthorityCrl]: KnexOriginal.CompositeTableType<
      TCertificateAuthorityCrl,
      TCertificateAuthorityCrlInsert,
      TCertificateAuthorityCrlUpdate
    >;
    [TableName.CertificateAuthorityCrossSignedCert]: KnexOriginal.CompositeTableType<
      TCertificateAuthorityCrossSignedCerts,
      TCertificateAuthorityCrossSignedCertsInsert,
      TCertificateAuthorityCrossSignedCertsUpdate
    >;
    [TableName.InternalCertificateAuthority]: KnexOriginal.CompositeTableType<
      TInternalCertificateAuthorities,
      TInternalCertificateAuthoritiesInsert,
      TInternalCertificateAuthoritiesUpdate
    >;
    [TableName.ExternalCertificateAuthority]: KnexOriginal.CompositeTableType<
      TExternalCertificateAuthorities,
      TExternalCertificateAuthoritiesInsert,
      TExternalCertificateAuthoritiesUpdate
    >;
    [TableName.Certificate]: KnexOriginal.CompositeTableType<TCertificates, TCertificatesInsert, TCertificatesUpdate>;
    [TableName.CertificateRequests]: KnexOriginal.CompositeTableType<
      TCertificateRequests,
      TCertificateRequestsInsert,
      TCertificateRequestsUpdate
    >;
    [TableName.CertificateTemplate]: KnexOriginal.CompositeTableType<
      TCertificateTemplates,
      TCertificateTemplatesInsert,
      TCertificateTemplatesUpdate
    >;
    [TableName.PkiCertificateTemplateV2]: KnexOriginal.CompositeTableType<
      TPkiCertificateTemplatesV2,
      TPkiCertificateTemplatesV2Insert,
      TPkiCertificateTemplatesV2Update
    >;
    [TableName.PkiCertificateProfile]: KnexOriginal.CompositeTableType<
      TPkiCertificateProfiles,
      TPkiCertificateProfilesInsert,
      TPkiCertificateProfilesUpdate
    >;
    [TableName.PkiApplication]: KnexOriginal.CompositeTableType<
      TPkiApplications,
      TPkiApplicationsInsert,
      TPkiApplicationsUpdate
    >;
    [TableName.PkiApplicationProfile]: KnexOriginal.CompositeTableType<
      TPkiApplicationProfiles,
      TPkiApplicationProfilesInsert,
      TPkiApplicationProfilesUpdate
    >;
    [TableName.PkiEstEnrollmentConfig]: KnexOriginal.CompositeTableType<
      TPkiEstEnrollmentConfigs,
      TPkiEstEnrollmentConfigsInsert,
      TPkiEstEnrollmentConfigsUpdate
    >;
    [TableName.PkiMicrosoftAutoenrollmentConfig]: KnexOriginal.CompositeTableType<
      TPkiMicrosoftAutoenrollmentConfigs,
      TPkiMicrosoftAutoenrollmentConfigsInsert,
      TPkiMicrosoftAutoenrollmentConfigsUpdate
    >;
    [TableName.PkiMicrosoftAutoenrollmentRequest]: KnexOriginal.CompositeTableType<
      TPkiMicrosoftAutoenrollmentRequests,
      TPkiMicrosoftAutoenrollmentRequestsInsert,
      TPkiMicrosoftAutoenrollmentRequestsUpdate
    >;
    [TableName.PkiScepEnrollmentConfig]: KnexOriginal.CompositeTableType<
      TPkiScepEnrollmentConfigs,
      TPkiScepEnrollmentConfigsInsert,
      TPkiScepEnrollmentConfigsUpdate
    >;
    [TableName.PkiScepTransaction]: KnexOriginal.CompositeTableType<
      TPkiScepTransactions,
      TPkiScepTransactionsInsert,
      TPkiScepTransactionsUpdate
    >;
    [TableName.PkiScepDynamicChallenge]: KnexOriginal.CompositeTableType<
      TPkiScepDynamicChallenges,
      TPkiScepDynamicChallengesInsert,
      TPkiScepDynamicChallengesUpdate
    >;
    [TableName.PkiApiEnrollmentConfig]: KnexOriginal.CompositeTableType<
      TPkiApiEnrollmentConfigs,
      TPkiApiEnrollmentConfigsInsert,
      TPkiApiEnrollmentConfigsUpdate
    >;
    [TableName.PkiAcmeEnrollmentConfig]: KnexOriginal.CompositeTableType<
      TPkiAcmeEnrollmentConfigs,
      TPkiAcmeEnrollmentConfigsInsert,
      TPkiAcmeEnrollmentConfigsUpdate
    >;
    [TableName.PkiAcmeAccount]: KnexOriginal.CompositeTableType<
      TPkiAcmeAccounts,
      TPkiAcmeAccountsInsert,
      TPkiAcmeAccountsUpdate
    >;
    [TableName.PkiAcmeOrder]: KnexOriginal.CompositeTableType<
      TPkiAcmeOrders,
      TPkiAcmeOrdersInsert,
      TPkiAcmeOrdersUpdate
    >;
    [TableName.PkiAcmeAuth]: KnexOriginal.CompositeTableType<TPkiAcmeAuths, TPkiAcmeAuthsInsert, TPkiAcmeAuthsUpdate>;
    [TableName.PkiAcmeOrderAuth]: KnexOriginal.CompositeTableType<
      TPkiAcmeOrderAuths,
      TPkiAcmeOrderAuthsInsert,
      TPkiAcmeOrderAuthsUpdate
    >;
    [TableName.PkiAcmeChallenge]: KnexOriginal.CompositeTableType<
      TPkiAcmeChallenges,
      TPkiAcmeChallengesInsert,
      TPkiAcmeChallengesUpdate
    >;
    [TableName.CertificateTemplateEstConfig]: KnexOriginal.CompositeTableType<
      TCertificateTemplateEstConfigs,
      TCertificateTemplateEstConfigsInsert,
      TCertificateTemplateEstConfigsUpdate
    >;
    [TableName.CertificateBody]: KnexOriginal.CompositeTableType<
      TCertificateBodies,
      TCertificateBodiesInsert,
      TCertificateBodiesUpdate
    >;
    [TableName.CertificateSecret]: KnexOriginal.CompositeTableType<
      TCertificateSecrets,
      TCertificateSecretsInsert,
      TCertificateSecretsUpdate
    >;
    [TableName.PkiAlert]: KnexOriginal.CompositeTableType<TPkiAlerts, TPkiAlertsInsert, TPkiAlertsUpdate>;
    [TableName.PkiAlertsV2]: KnexOriginal.CompositeTableType<TPkiAlertsV2, TPkiAlertsV2Insert, TPkiAlertsV2Update>;
    [TableName.PkiAlertChannels]: KnexOriginal.CompositeTableType<
      TPkiAlertChannels,
      TPkiAlertChannelsInsert,
      TPkiAlertChannelsUpdate
    >;
    [TableName.PkiAlertHistory]: KnexOriginal.CompositeTableType<
      TPkiAlertHistory,
      TPkiAlertHistoryInsert,
      TPkiAlertHistoryUpdate
    >;
    [TableName.PkiAlertHistoryCertificate]: KnexOriginal.CompositeTableType<
      TPkiAlertHistoryCertificate,
      TPkiAlertHistoryCertificateInsert,
      TPkiAlertHistoryCertificateUpdate
    >;
    [TableName.PkiCollection]: KnexOriginal.CompositeTableType<
      TPkiCollections,
      TPkiCollectionsInsert,
      TPkiCollectionsUpdate
    >;
    [TableName.PkiCollectionItem]: KnexOriginal.CompositeTableType<
      TPkiCollectionItems,
      TPkiCollectionItemsInsert,
      TPkiCollectionItemsUpdate
    >;
    [TableName.PkiSubscriber]: KnexOriginal.CompositeTableType<
      TPkiSubscribers,
      TPkiSubscribersInsert,
      TPkiSubscribersUpdate
    >;
    [TableName.PkiSync]: KnexOriginal.CompositeTableType<TPkiSyncs, TPkiSyncsInsert, TPkiSyncsUpdate>;
    [TableName.PkiDiscoveryConfig]: KnexOriginal.CompositeTableType<
      TPkiDiscoveryConfigs,
      TPkiDiscoveryConfigsInsert,
      TPkiDiscoveryConfigsUpdate
    >;
    [TableName.PkiCertificateInstallation]: KnexOriginal.CompositeTableType<
      TPkiCertificateInstallations,
      TPkiCertificateInstallationsInsert,
      TPkiCertificateInstallationsUpdate
    >;
    [TableName.PkiDiscoveryInstallation]: KnexOriginal.CompositeTableType<
      TPkiDiscoveryInstallations,
      TPkiDiscoveryInstallationsInsert,
      TPkiDiscoveryInstallationsUpdate
    >;
    [TableName.PkiCertificateInstallationCert]: KnexOriginal.CompositeTableType<
      TPkiCertificateInstallationCerts,
      TPkiCertificateInstallationCertsInsert,
      TPkiCertificateInstallationCertsUpdate
    >;
    [TableName.PkiDiscoveryScanHistory]: KnexOriginal.CompositeTableType<
      TPkiDiscoveryScanHistory,
      TPkiDiscoveryScanHistoryInsert,
      TPkiDiscoveryScanHistoryUpdate
    >;
    [TableName.PkiSigners]: KnexOriginal.CompositeTableType<TPkiSigners, TPkiSignersInsert, TPkiSignersUpdate>;
    [TableName.PkiSignerCertificateIssuanceJobs]: KnexOriginal.CompositeTableType<
      TPkiSignerCertificateIssuanceJobs,
      TPkiSignerCertificateIssuanceJobsInsert,
      TPkiSignerCertificateIssuanceJobsUpdate
    >;
    [TableName.PkiSignerCertificateRevocations]: KnexOriginal.CompositeTableType<
      TPkiSignerCertificateRevocations,
      TPkiSignerCertificateRevocationsInsert,
      TPkiSignerCertificateRevocationsUpdate
    >;
    [TableName.PkiSigningOperations]: KnexOriginal.CompositeTableType<
      TPkiSigningOperations,
      TPkiSigningOperationsInsert,
      TPkiSigningOperationsUpdate
    >;
    [TableName.CertificateSync]: KnexOriginal.CompositeTableType<
      TCertificateSyncs,
      TCertificateSyncsInsert,
      TCertificateSyncsUpdate
    >;
    [TableName.UserGroupMembership]: KnexOriginal.CompositeTableType<
      TUserGroupMembership,
      TUserGroupMembershipInsert,
      TUserGroupMembershipUpdate
    >;
    [TableName.IdentityGroupMembership]: KnexOriginal.CompositeTableType<
      TIdentityGroupMembership,
      TIdentityGroupMembershipInsert,
      TIdentityGroupMembershipUpdate
    >;
    [TableName.UserAliases]: KnexOriginal.CompositeTableType<TUserAliases, TUserAliasesInsert, TUserAliasesUpdate>;
    [TableName.UserEncryptionKey]: KnexOriginal.CompositeTableType<
      TUserEncryptionKeys,
      TUserEncryptionKeysInsert,
      TUserEncryptionKeysUpdate
    >;
    [TableName.AuthTokens]: KnexOriginal.CompositeTableType<TAuthTokens, TAuthTokensInsert, TAuthTokensUpdate>;
    [TableName.AuthTokenSession]: KnexOriginal.CompositeTableType<
      TAuthTokenSessions,
      TAuthTokenSessionsInsert,
      TAuthTokenSessionsUpdate
    >;
    [TableName.BackupPrivateKey]: KnexOriginal.CompositeTableType<
      TBackupPrivateKey,
      TBackupPrivateKeyInsert,
      TBackupPrivateKeyUpdate
    >;
    [TableName.Organization]: KnexOriginal.CompositeTableType<
      TOrganizations,
      TOrganizationsInsert,
      TOrganizationsUpdate
    >;
    [TableName.IncidentContact]: KnexOriginal.CompositeTableType<
      TIncidentContacts,
      TIncidentContactsInsert,
      TIncidentContactsUpdate
    >;
    [TableName.UserAction]: KnexOriginal.CompositeTableType<TUserActions, TUserActionsInsert, TUserActionsUpdate>;
    [TableName.SignupOnboardingResponse]: KnexOriginal.CompositeTableType<
      TSignupOnboardingResponses,
      TSignupOnboardingResponsesInsert,
      TSignupOnboardingResponsesUpdate
    >;
    [TableName.SmtpOAuthRefreshToken]: KnexOriginal.CompositeTableType<
      TSmtpOauthRefreshTokens,
      TSmtpOauthRefreshTokensInsert,
      TSmtpOauthRefreshTokensUpdate
    >;
    [TableName.SuperAdmin]: KnexOriginal.CompositeTableType<TSuperAdmin, TSuperAdminInsert, TSuperAdminUpdate>;
    [TableName.Project]: KnexOriginal.CompositeTableType<TProjects, TProjectsInsert, TProjectsUpdate>;
    [TableName.Environment]: KnexOriginal.CompositeTableType<
      TProjectEnvironments,
      TProjectEnvironmentsInsert,
      TProjectEnvironmentsUpdate
    >;
    [TableName.ProjectAccessRequest]: KnexOriginal.CompositeTableType<
      TProjectAccessRequests,
      TProjectAccessRequestsInsert,
      TProjectAccessRequestsUpdate
    >;
    [TableName.ProjectBot]: KnexOriginal.CompositeTableType<TProjectBots, TProjectBotsInsert, TProjectBotsUpdate>;
    [TableName.ProjectKeys]: KnexOriginal.CompositeTableType<TProjectKeys, TProjectKeysInsert, TProjectKeysUpdate>;
    [TableName.Secret]: KnexOriginal.CompositeTableType<TSecrets, TSecretsInsert, TSecretsUpdate>;
    [TableName.SecretReference]: KnexOriginal.CompositeTableType<
      TSecretReferences,
      TSecretReferencesInsert,
      TSecretReferencesUpdate
    >;
    [TableName.SecretBlindIndex]: KnexOriginal.CompositeTableType<
      TSecretBlindIndexes,
      TSecretBlindIndexesInsert,
      TSecretBlindIndexesUpdate
    >;
    [TableName.SecretVersion]: KnexOriginal.CompositeTableType<
      TSecretVersions,
      TSecretVersionsInsert,
      TSecretVersionsUpdate
    >;
    [TableName.SecretFolder]: KnexOriginal.CompositeTableType<
      TSecretFolders,
      TSecretFoldersInsert,
      TSecretFoldersUpdate
    >;
    [TableName.SecretFolderVersion]: KnexOriginal.CompositeTableType<
      TSecretFolderVersions,
      TSecretFolderVersionsInsert,
      TSecretFolderVersionsUpdate
    >;
    [TableName.SecretSharing]: KnexOriginal.CompositeTableType<
      TSecretSharing,
      TSecretSharingInsert,
      TSecretSharingUpdate
    >;
    [TableName.SecretTag]: KnexOriginal.CompositeTableType<TSecretTags, TSecretTagsInsert, TSecretTagsUpdate>;
    [TableName.SecretImport]: KnexOriginal.CompositeTableType<
      TSecretImports,
      TSecretImportsInsert,
      TSecretImportsUpdate
    >;
    [TableName.ProjectFolderGrant]: KnexOriginal.CompositeTableType<
      TProjectFolderGrants,
      TProjectFolderGrantsInsert,
      TProjectFolderGrantsUpdate
    >;
    [TableName.Integration]: KnexOriginal.CompositeTableType<TIntegrations, TIntegrationsInsert, TIntegrationsUpdate>;
    [TableName.Webhook]: KnexOriginal.CompositeTableType<TWebhooks, TWebhooksInsert, TWebhooksUpdate>;
    [TableName.ServiceToken]: KnexOriginal.CompositeTableType<
      TServiceTokens,
      TServiceTokensInsert,
      TServiceTokensUpdate
    >;
    [TableName.IntegrationAuth]: KnexOriginal.CompositeTableType<
      TIntegrationAuths,
      TIntegrationAuthsInsert,
      TIntegrationAuthsUpdate
    >;
    [TableName.Identity]: KnexOriginal.CompositeTableType<TIdentities, TIdentitiesInsert, TIdentitiesUpdate>;
    [TableName.IdentityTokenAuth]: KnexOriginal.CompositeTableType<
      TIdentityTokenAuths,
      TIdentityTokenAuthsInsert,
      TIdentityTokenAuthsUpdate
    >;
    [TableName.IdentityUniversalAuth]: KnexOriginal.CompositeTableType<
      TIdentityUniversalAuths,
      TIdentityUniversalAuthsInsert,
      TIdentityUniversalAuthsUpdate
    >;
    [TableName.IdentityMetadata]: KnexOriginal.CompositeTableType<
      TIdentityMetadata,
      TIdentityMetadataInsert,
      TIdentityMetadataUpdate
    >;
    [TableName.IdentityKubernetesAuth]: KnexOriginal.CompositeTableType<
      TIdentityKubernetesAuths,
      TIdentityKubernetesAuthsInsert,
      TIdentityKubernetesAuthsUpdate
    >;
    [TableName.IdentityGcpAuth]: KnexOriginal.CompositeTableType<
      TIdentityGcpAuths,
      TIdentityGcpAuthsInsert,
      TIdentityGcpAuthsUpdate
    >;
    [TableName.IdentityAliCloudAuth]: KnexOriginal.CompositeTableType<
      TIdentityAlicloudAuths,
      TIdentityAlicloudAuthsInsert,
      TIdentityAlicloudAuthsUpdate
    >;
    [TableName.IdentityTlsCertAuth]: KnexOriginal.CompositeTableType<
      TIdentityTlsCertAuths,
      TIdentityTlsCertAuthsInsert,
      TIdentityTlsCertAuthsUpdate
    >;
    [TableName.IdentityAwsAuth]: KnexOriginal.CompositeTableType<
      TIdentityAwsAuths,
      TIdentityAwsAuthsInsert,
      TIdentityAwsAuthsUpdate
    >;
    [TableName.IdentityAzureAuth]: KnexOriginal.CompositeTableType<
      TIdentityAzureAuths,
      TIdentityAzureAuthsInsert,
      TIdentityAzureAuthsUpdate
    >;
    [TableName.IdentityOciAuth]: KnexOriginal.CompositeTableType<
      TIdentityOciAuths,
      TIdentityOciAuthsInsert,
      TIdentityOciAuthsUpdate
    >;
    [TableName.IdentityOidcAuth]: KnexOriginal.CompositeTableType<
      TIdentityOidcAuths,
      TIdentityOidcAuthsInsert,
      TIdentityOidcAuthsUpdate
    >;
    [TableName.IdentityJwtAuth]: KnexOriginal.CompositeTableType<
      TIdentityJwtAuths,
      TIdentityJwtAuthsInsert,
      TIdentityJwtAuthsUpdate
    >;
    [TableName.IdentityLdapAuth]: KnexOriginal.CompositeTableType<
      TIdentityLdapAuths,
      TIdentityLdapAuthsInsert,
      TIdentityLdapAuthsUpdate
    >;
    [TableName.IdentitySpiffeAuth]: KnexOriginal.CompositeTableType<
      TIdentitySpiffeAuths,
      TIdentitySpiffeAuthsInsert,
      TIdentitySpiffeAuthsUpdate
    >;
    [TableName.IdentityUaClientSecret]: KnexOriginal.CompositeTableType<
      TIdentityUaClientSecrets,
      TIdentityUaClientSecretsInsert,
      TIdentityUaClientSecretsUpdate
    >;
    [TableName.IdentityAccessToken]: KnexOriginal.CompositeTableType<
      TIdentityAccessTokens,
      TIdentityAccessTokensInsert,
      TIdentityAccessTokensUpdate
    >;
    [TableName.IdentityAuthTemplate]: KnexOriginal.CompositeTableType<
      TIdentityAuthTemplates,
      TIdentityAuthTemplatesInsert,
      TIdentityAuthTemplatesUpdate
    >;

    [TableName.AccessApprovalPolicy]: KnexOriginal.CompositeTableType<
      TAccessApprovalPolicies,
      TAccessApprovalPoliciesInsert,
      TAccessApprovalPoliciesUpdate
    >;

    [TableName.AccessApprovalPolicyApprover]: KnexOriginal.CompositeTableType<
      TAccessApprovalPoliciesApprovers,
      TAccessApprovalPoliciesApproversInsert,
      TAccessApprovalPoliciesApproversUpdate
    >;

    [TableName.AccessApprovalPolicyBypasser]: KnexOriginal.CompositeTableType<
      TAccessApprovalPoliciesBypassers,
      TAccessApprovalPoliciesBypassersInsert,
      TAccessApprovalPoliciesBypassersUpdate
    >;

    [TableName.AccessApprovalPolicyEnvironment]: KnexOriginal.CompositeTableType<
      TAccessApprovalPoliciesEnvironments,
      TAccessApprovalPoliciesEnvironmentsInsert,
      TAccessApprovalPoliciesEnvironmentsUpdate
    >;

    [TableName.AccessApprovalRequest]: KnexOriginal.CompositeTableType<
      TAccessApprovalRequests,
      TAccessApprovalRequestsInsert,
      TAccessApprovalRequestsUpdate
    >;

    [TableName.AccessApprovalRequestReviewer]: KnexOriginal.CompositeTableType<
      TAccessApprovalRequestsReviewers,
      TAccessApprovalRequestsReviewersInsert,
      TAccessApprovalRequestsReviewersUpdate
    >;

    [TableName.ScimToken]: KnexOriginal.CompositeTableType<TScimTokens, TScimTokensInsert, TScimTokensUpdate>;
    [TableName.ScimEvents]: KnexOriginal.CompositeTableType<TScimEvents, TScimEventsInsert, TScimEventsUpdate>;
    [TableName.SecretApprovalPolicy]: KnexOriginal.CompositeTableType<
      TSecretApprovalPolicies,
      TSecretApprovalPoliciesInsert,
      TSecretApprovalPoliciesUpdate
    >;
    [TableName.SecretApprovalPolicyApprover]: KnexOriginal.CompositeTableType<
      TSecretApprovalPoliciesApprovers,
      TSecretApprovalPoliciesApproversInsert,
      TSecretApprovalPoliciesApproversUpdate
    >;
    [TableName.SecretApprovalPolicyBypasser]: KnexOriginal.CompositeTableType<
      TSecretApprovalPoliciesBypassers,
      TSecretApprovalPoliciesBypassersInsert,
      TSecretApprovalPoliciesBypassersUpdate
    >;
    [TableName.SecretApprovalRequest]: KnexOriginal.CompositeTableType<
      TSecretApprovalRequests,
      TSecretApprovalRequestsInsert,
      TSecretApprovalRequestsUpdate
    >;
    [TableName.SecretApprovalRequestReviewer]: KnexOriginal.CompositeTableType<
      TSecretApprovalRequestsReviewers,
      TSecretApprovalRequestsReviewersInsert,
      TSecretApprovalRequestsReviewersUpdate
    >;
    [TableName.SecretApprovalRequestSecret]: KnexOriginal.CompositeTableType<
      TSecretApprovalRequestsSecrets,
      TSecretApprovalRequestsSecretsInsert,
      TSecretApprovalRequestsSecretsUpdate
    >;
    [TableName.SecretApprovalRequestSecretTag]: KnexOriginal.CompositeTableType<
      TSecretApprovalRequestSecretTags,
      TSecretApprovalRequestSecretTagsInsert,
      TSecretApprovalRequestSecretTagsUpdate
    >;
    [TableName.SecretApprovalPolicyEnvironment]: KnexOriginal.CompositeTableType<
      TSecretApprovalPoliciesEnvironments,
      TSecretApprovalPoliciesEnvironmentsInsert,
      TSecretApprovalPoliciesEnvironmentsUpdate
    >;
    [TableName.DynamicSecret]: KnexOriginal.CompositeTableType<
      TDynamicSecrets,
      TDynamicSecretsInsert,
      TDynamicSecretsUpdate
    >;
    [TableName.DynamicSecretLease]: KnexOriginal.CompositeTableType<
      TDynamicSecretLeases,
      TDynamicSecretLeasesInsert,
      TDynamicSecretLeasesUpdate
    >;
    [TableName.EmailDomains]: KnexOriginal.CompositeTableType<TEmailDomains, TEmailDomainsInsert, TEmailDomainsUpdate>;
    [TableName.SamlConfig]: KnexOriginal.CompositeTableType<TSamlConfigs, TSamlConfigsInsert, TSamlConfigsUpdate>;
    [TableName.OauthClient]: KnexOriginal.CompositeTableType<TOauthClients, TOauthClientsInsert, TOauthClientsUpdate>;
    [TableName.OauthAuthorization]: KnexOriginal.CompositeTableType<
      TOauthAuthorizations,
      TOauthAuthorizationsInsert,
      TOauthAuthorizationsUpdate
    >;
    [TableName.OidcConfig]: KnexOriginal.CompositeTableType<TOidcConfigs, TOidcConfigsInsert, TOidcConfigsUpdate>;
    [TableName.LdapConfig]: KnexOriginal.CompositeTableType<TLdapConfigs, TLdapConfigsInsert, TLdapConfigsUpdate>;
    [TableName.LdapGroupMap]: KnexOriginal.CompositeTableType<
      TLdapGroupMaps,
      TLdapGroupMapsInsert,
      TLdapGroupMapsUpdate
    >;
    [TableName.OrgBot]: KnexOriginal.CompositeTableType<TOrgBots, TOrgBotsInsert, TOrgBotsUpdate>;
    [TableName.AuditLog]: KnexOriginal.CompositeTableType<TAuditLogs, TAuditLogsInsert, TAuditLogsUpdate>;
    [TableName.AuditLogStream]: KnexOriginal.CompositeTableType<
      TAuditLogStreams,
      TAuditLogStreamsInsert,
      TAuditLogStreamsUpdate
    >;
    [TableName.AuditLogSettings]: KnexOriginal.CompositeTableType<
      TAuditLogSettings,
      TAuditLogSettingsInsert,
      TAuditLogSettingsUpdate
    >;
    [TableName.AuditReport]: KnexOriginal.CompositeTableType<TAuditReports, TAuditReportsInsert, TAuditReportsUpdate>;
    [TableName.GitAppInstallSession]: KnexOriginal.CompositeTableType<
      TGitAppInstallSessions,
      TGitAppInstallSessionsInsert,
      TGitAppInstallSessionsUpdate
    >;
    [TableName.GitAppOrg]: KnexOriginal.CompositeTableType<TGitAppOrg, TGitAppOrgInsert, TGitAppOrgUpdate>;
    [TableName.SecretScanningGitRisk]: KnexOriginal.CompositeTableType<
      TSecretScanningGitRisks,
      TSecretScanningGitRisksInsert,
      TSecretScanningGitRisksUpdate
    >;
    [TableName.TrustedIps]: KnexOriginal.CompositeTableType<TTrustedIps, TTrustedIpsInsert, TTrustedIpsUpdate>;
    [TableName.SecretV2]: KnexOriginal.CompositeTableType<TSecretsV2, TSecretsV2Insert, TSecretsV2Update>;
    [TableName.SecretVersionV2]: KnexOriginal.CompositeTableType<
      TSecretVersionsV2,
      TSecretVersionsV2Insert,
      TSecretVersionsV2Update
    >;
    [TableName.SecretReferenceV2]: KnexOriginal.CompositeTableType<
      TSecretReferencesV2,
      TSecretReferencesV2Insert,
      TSecretReferencesV2Update
    >;
    [TableName.SecretReadActivity]: KnexOriginal.CompositeTableType<
      TSecretReadActivity,
      TSecretReadActivityInsert,
      TSecretReadActivityUpdate
    >;
    // Junction tables
    [TableName.SecretV2JnTag]: KnexOriginal.CompositeTableType<
      TSecretV2TagJunction,
      TSecretV2TagJunctionInsert,
      TSecretV2TagJunctionUpdate
    >;
    [TableName.JnSecretTag]: KnexOriginal.CompositeTableType<
      TSecretTagJunction,
      TSecretTagJunctionInsert,
      TSecretTagJunctionUpdate
    >;
    [TableName.SecretVersionTag]: KnexOriginal.CompositeTableType<
      TSecretVersionTagJunction,
      TSecretVersionTagJunctionInsert,
      TSecretVersionTagJunctionUpdate
    >;
    [TableName.SecretVersionV2Tag]: KnexOriginal.CompositeTableType<
      TSecretVersionV2TagJunction,
      TSecretVersionV2TagJunctionInsert,
      TSecretVersionV2TagJunctionUpdate
    >;
    [TableName.SecretApprovalRequestSecretV2]: KnexOriginal.CompositeTableType<
      TSecretApprovalRequestsSecretsV2,
      TSecretApprovalRequestsSecretsV2Insert,
      TSecretApprovalRequestsSecretsV2Update
    >;
    [TableName.SecretApprovalRequestSecretTagV2]: KnexOriginal.CompositeTableType<
      TSecretApprovalRequestSecretTagsV2,
      TSecretApprovalRequestSecretTagsV2Insert,
      TSecretApprovalRequestSecretTagsV2Update
    >;
    // KMS service
    [TableName.KmsServerRootConfig]: KnexOriginal.CompositeTableType<
      TKmsRootConfig,
      TKmsRootConfigInsert,
      TKmsRootConfigUpdate
    >;
    [TableName.KmsLegacyEncryptionKey]: KnexOriginal.CompositeTableType<
      TKmsLegacyEncryptionKeys,
      TKmsLegacyEncryptionKeysInsert,
      TKmsLegacyEncryptionKeysUpdate
    >;
    [TableName.KmsKekHistory]: KnexOriginal.CompositeTableType<
      TKmsKekHistory,
      TKmsKekHistoryInsert,
      TKmsKekHistoryUpdate
    >;
    [TableName.InternalKms]: KnexOriginal.CompositeTableType<TInternalKms, TInternalKmsInsert, TInternalKmsUpdate>;
    [TableName.InternalKmsKeyVersion]: KnexOriginal.CompositeTableType<
      TInternalKmsKeyVersion,
      TInternalKmsKeyVersionInsert,
      TInternalKmsKeyVersionUpdate
    >;
    [TableName.ExternalKms]: KnexOriginal.CompositeTableType<TExternalKms, TExternalKmsInsert, TExternalKmsUpdate>;
    [TableName.KmsKey]: KnexOriginal.CompositeTableType<TKmsKeys, TKmsKeysInsert, TKmsKeysUpdate>;
    [TableName.KmsKeyVersion]: KnexOriginal.CompositeTableType<
      TKmsKeyVersions,
      TKmsKeyVersionsInsert,
      TKmsKeyVersionsUpdate
    >;
    [TableName.SlackIntegrations]: KnexOriginal.CompositeTableType<
      TSlackIntegrations,
      TSlackIntegrationsInsert,
      TSlackIntegrationsUpdate
    >;
    [TableName.ProjectSlackConfigs]: KnexOriginal.CompositeTableType<
      TProjectSlackConfigs,
      TProjectSlackConfigsInsert,
      TProjectSlackConfigsUpdate
    >;
    [TableName.WorkflowIntegrations]: KnexOriginal.CompositeTableType<
      TWorkflowIntegrations,
      TWorkflowIntegrationsInsert,
      TWorkflowIntegrationsUpdate
    >;
    [TableName.ExternalGroupOrgRoleMapping]: KnexOriginal.CompositeTableType<
      TExternalGroupOrgRoleMappings,
      TExternalGroupOrgRoleMappingsInsert,
      TExternalGroupOrgRoleMappingsUpdate
    >;
    [TableName.ProjectTemplates]: KnexOriginal.CompositeTableType<
      TProjectTemplates,
      TProjectTemplatesInsert,
      TProjectTemplatesUpdate
    >;
    [TableName.ProjectTemplateUserMembership]: KnexOriginal.CompositeTableType<
      TProjectTemplateUserMemberships,
      TProjectTemplateUserMembershipsInsert,
      TProjectTemplateUserMembershipsUpdate
    >;
    [TableName.ProjectTemplateGroupMembership]: KnexOriginal.CompositeTableType<
      TProjectTemplateGroupMemberships,
      TProjectTemplateGroupMembershipsInsert,
      TProjectTemplateGroupMembershipsUpdate
    >;
    [TableName.ProjectTemplateIdentityMembership]: KnexOriginal.CompositeTableType<
      TProjectTemplateIdentityMemberships,
      TProjectTemplateIdentityMembershipsInsert,
      TProjectTemplateIdentityMembershipsUpdate
    >;
    [TableName.TotpConfig]: KnexOriginal.CompositeTableType<TTotpConfigs, TTotpConfigsInsert, TTotpConfigsUpdate>;
    [TableName.ProjectSplitBackfillIds]: KnexOriginal.CompositeTableType<
      TProjectSplitBackfillIds,
      TProjectSplitBackfillIdsInsert,
      TProjectSplitBackfillIdsUpdate
    >;
    [TableName.ResourceMetadata]: KnexOriginal.CompositeTableType<
      TResourceMetadata,
      TResourceMetadataInsert,
      TResourceMetadataUpdate
    >;
    [TableName.Alert]: KnexOriginal.CompositeTableType<TAlerts, TAlertsInsert, TAlertsUpdate>;
    [TableName.AlertChannel]: KnexOriginal.CompositeTableType<
      TAlertChannels,
      TAlertChannelsInsert,
      TAlertChannelsUpdate
    >;
    [TableName.AlertChannelRecipient]: KnexOriginal.CompositeTableType<
      TAlertChannelRecipients,
      TAlertChannelRecipientsInsert,
      TAlertChannelRecipientsUpdate
    >;
    [TableName.AlertChannelMembership]: KnexOriginal.CompositeTableType<
      TAlertChannelMemberships,
      TAlertChannelMembershipsInsert,
      TAlertChannelMembershipsUpdate
    >;
    [TableName.AlertHistory]: KnexOriginal.CompositeTableType<TAlertHistory, TAlertHistoryInsert, TAlertHistoryUpdate>;
    [TableName.AlertHistoryTarget]: KnexOriginal.CompositeTableType<
      TAlertHistoryTarget,
      TAlertHistoryTargetInsert,
      TAlertHistoryTargetUpdate
    >;
    [TableName.AlertSlackMessage]: KnexOriginal.CompositeTableType<
      TAlertSlackMessages,
      TAlertSlackMessagesInsert,
      TAlertSlackMessagesUpdate
    >;
    [TableName.ApprovalRequestSlackMessage]: KnexOriginal.CompositeTableType<
      TApprovalRequestSlackMessages,
      TApprovalRequestSlackMessagesInsert,
      TApprovalRequestSlackMessagesUpdate
    >;
    [TableName.PamAccessRequestSlackMessage]: KnexOriginal.CompositeTableType<
      TPamAccessRequestSlackMessages,
      TPamAccessRequestSlackMessagesInsert,
      TPamAccessRequestSlackMessagesUpdate
    >;
    [TableName.AppConnection]: KnexOriginal.CompositeTableType<
      TAppConnections,
      TAppConnectionsInsert,
      TAppConnectionsUpdate
    >;
    [TableName.HsmConnector]: KnexOriginal.CompositeTableType<
      THsmConnectors,
      THsmConnectorsInsert,
      THsmConnectorsUpdate
    >;
    [TableName.SecretSync]: KnexOriginal.CompositeTableType<TSecretSyncs, TSecretSyncsInsert, TSecretSyncsUpdate>;
    [TableName.KmipClient]: KnexOriginal.CompositeTableType<TKmipClients, TKmipClientsInsert, TKmipClientsUpdate>;
    [TableName.KmipOrgConfig]: KnexOriginal.CompositeTableType<
      TKmipOrgConfigs,
      TKmipOrgConfigsInsert,
      TKmipOrgConfigsUpdate
    >;
    [TableName.KmipOrgServerCertificates]: KnexOriginal.CompositeTableType<
      TKmipOrgServerCertificates,
      TKmipOrgServerCertificatesInsert,
      TKmipOrgServerCertificatesUpdate
    >;
    [TableName.KmipClientCertificates]: KnexOriginal.CompositeTableType<
      TKmipClientCertificates,
      TKmipClientCertificatesInsert,
      TKmipClientCertificatesUpdate
    >;
    [TableName.KmipServer]: KnexOriginal.CompositeTableType<TKmipServers, TKmipServersInsert, TKmipServersUpdate>;
    [TableName.Gateway]: KnexOriginal.CompositeTableType<TGateways, TGatewaysInsert, TGatewaysUpdate>;
    [TableName.ProjectGateway]: KnexOriginal.CompositeTableType<
      TProjectGateways,
      TProjectGatewaysInsert,
      TProjectGatewaysUpdate
    >;
    [TableName.OrgGatewayConfig]: KnexOriginal.CompositeTableType<
      TOrgGatewayConfig,
      TOrgGatewayConfigInsert,
      TOrgGatewayConfigUpdate
    >;
    [TableName.OrgAgentProxyConfig]: KnexOriginal.CompositeTableType<
      TOrgAgentProxyConfig,
      TOrgAgentProxyConfigInsert,
      TOrgAgentProxyConfigUpdate
    >;
    [TableName.ProxiedService]: KnexOriginal.CompositeTableType<
      TProxiedServices,
      TProxiedServicesInsert,
      TProxiedServicesUpdate
    >;
    [TableName.ProxiedServiceCredential]: KnexOriginal.CompositeTableType<
      TProxiedServiceCredentials,
      TProxiedServiceCredentialsInsert,
      TProxiedServiceCredentialsUpdate
    >;
    [TableName.SecretRotationV2]: KnexOriginal.CompositeTableType<
      TSecretRotationsV2,
      TSecretRotationsV2Insert,
      TSecretRotationsV2Update
    >;
    [TableName.SecretRotationV2SecretMapping]: KnexOriginal.CompositeTableType<
      TSecretRotationV2SecretMappings,
      TSecretRotationV2SecretMappingsInsert,
      TSecretRotationV2SecretMappingsUpdate
    >;
    [TableName.MicrosoftTeamsIntegrations]: KnexOriginal.CompositeTableType<
      TMicrosoftTeamsIntegrations,
      TMicrosoftTeamsIntegrationsInsert,
      TMicrosoftTeamsIntegrationsUpdate
    >;
    [TableName.ProjectMicrosoftTeamsConfigs]: KnexOriginal.CompositeTableType<
      TProjectMicrosoftTeamsConfigs,
      TProjectMicrosoftTeamsConfigsInsert,
      TProjectMicrosoftTeamsConfigsUpdate
    >;
    [TableName.SecretReminderRecipients]: KnexOriginal.CompositeTableType<
      TSecretReminderRecipients,
      TSecretReminderRecipientsInsert,
      TSecretReminderRecipientsUpdate
    >;
    [TableName.GitHubApp]: KnexOriginal.CompositeTableType<TGithubApps, TGithubAppsInsert, TGithubAppsUpdate>;
    [TableName.GitHubAppConnection]: KnexOriginal.CompositeTableType<
      TGithubAppConnections,
      TGithubAppConnectionsInsert,
      TGithubAppConnectionsUpdate
    >;
    [TableName.GithubOrgSyncConfig]: KnexOriginal.CompositeTableType<
      TGithubOrgSyncConfigs,
      TGithubOrgSyncConfigsInsert,
      TGithubOrgSyncConfigsUpdate
    >;
    [TableName.HoneyTokenConfig]: KnexOriginal.CompositeTableType<
      THoneyTokenConfigs,
      THoneyTokenConfigsInsert,
      THoneyTokenConfigsUpdate
    >;
    [TableName.HoneyToken]: KnexOriginal.CompositeTableType<THoneyTokens, THoneyTokensInsert, THoneyTokensUpdate>;
    [TableName.HoneyTokenEvent]: KnexOriginal.CompositeTableType<
      THoneyTokenEvents,
      THoneyTokenEventsInsert,
      THoneyTokenEventsUpdate
    >;
    [TableName.HoneyTokenSecretMapping]: KnexOriginal.CompositeTableType<
      THoneyTokenSecretMappings,
      THoneyTokenSecretMappingsInsert,
      THoneyTokenSecretMappingsUpdate
    >;
    [TableName.FolderCommit]: KnexOriginal.CompositeTableType<
      TFolderCommits,
      TFolderCommitsInsert,
      TFolderCommitsUpdate
    >;
    [TableName.FolderCommitChanges]: KnexOriginal.CompositeTableType<
      TFolderCommitChanges,
      TFolderCommitChangesInsert,
      TFolderCommitChangesUpdate
    >;
    [TableName.FolderCheckpoint]: KnexOriginal.CompositeTableType<
      TFolderCheckpoints,
      TFolderCheckpointsInsert,
      TFolderCheckpointsUpdate
    >;
    [TableName.FolderCheckpointResources]: KnexOriginal.CompositeTableType<
      TFolderCheckpointResources,
      TFolderCheckpointResourcesInsert,
      TFolderCheckpointResourcesUpdate
    >;
    [TableName.FolderTreeCheckpoint]: KnexOriginal.CompositeTableType<
      TFolderTreeCheckpoints,
      TFolderTreeCheckpointsInsert,
      TFolderTreeCheckpointsUpdate
    >;
    [TableName.FolderTreeCheckpointResources]: KnexOriginal.CompositeTableType<
      TFolderTreeCheckpointResources,
      TFolderTreeCheckpointResourcesInsert,
      TFolderTreeCheckpointResourcesUpdate
    >;
    [TableName.SecretScanningDataSource]: KnexOriginal.CompositeTableType<
      TSecretScanningDataSources,
      TSecretScanningDataSourcesInsert,
      TSecretScanningDataSourcesUpdate
    >;
    [TableName.SecretScanningResource]: KnexOriginal.CompositeTableType<
      TSecretScanningResources,
      TSecretScanningResourcesInsert,
      TSecretScanningResourcesUpdate
    >;
    [TableName.InstanceRelayConfig]: KnexOriginal.CompositeTableType<
      TInstanceRelayConfig,
      TInstanceRelayConfigInsert,
      TInstanceRelayConfigUpdate
    >;
    [TableName.OrgRelayConfig]: KnexOriginal.CompositeTableType<
      TOrgRelayConfig,
      TOrgRelayConfigInsert,
      TOrgRelayConfigUpdate
    >;
    [TableName.Relay]: KnexOriginal.CompositeTableType<TRelays, TRelaysInsert, TRelaysUpdate>;
    [TableName.SecretScanningScan]: KnexOriginal.CompositeTableType<
      TSecretScanningScans,
      TSecretScanningScansInsert,
      TSecretScanningScansUpdate
    >;
    [TableName.SecretScanningFinding]: KnexOriginal.CompositeTableType<
      TSecretScanningFindings,
      TSecretScanningFindingsInsert,
      TSecretScanningFindingsUpdate
    >;
    [TableName.SecretScanningFindingLocation]: KnexOriginal.CompositeTableType<
      TSecretScanningFindingLocations,
      TSecretScanningFindingLocationsInsert,
      TSecretScanningFindingLocationsUpdate
    >;
    [TableName.SecretScanningConfig]: KnexOriginal.CompositeTableType<
      TSecretScanningConfigs,
      TSecretScanningConfigsInsert,
      TSecretScanningConfigsUpdate
    >;
    [TableName.Reminder]: KnexOriginal.CompositeTableType<TReminders, TRemindersInsert, TRemindersUpdate>;
    [TableName.ReminderRecipient]: KnexOriginal.CompositeTableType<
      TRemindersRecipients,
      TRemindersRecipientsInsert,
      TRemindersRecipientsUpdate
    >;
    [TableName.OrgGatewayConfigV2]: KnexOriginal.CompositeTableType<
      TOrgGatewayConfigV2,
      TOrgGatewayConfigV2Insert,
      TOrgGatewayConfigV2Update
    >;
    [TableName.GatewayV2]: KnexOriginal.CompositeTableType<TGatewaysV2, TGatewaysV2Insert, TGatewaysV2Update>;
    [TableName.ResourceTokenAuth]: KnexOriginal.CompositeTableType<
      TResourceTokenAuths,
      TResourceTokenAuthsInsert,
      TResourceTokenAuthsUpdate
    >;
    [TableName.ResourceAuthMethod]: KnexOriginal.CompositeTableType<
      TResourceAuthMethods,
      TResourceAuthMethodsInsert,
      TResourceAuthMethodsUpdate
    >;
    [TableName.ResourceAwsAuth]: KnexOriginal.CompositeTableType<
      TResourceAwsAuths,
      TResourceAwsAuthsInsert,
      TResourceAwsAuthsUpdate
    >;
    [TableName.ResourceGcpAuth]: KnexOriginal.CompositeTableType<
      TResourceGcpAuths,
      TResourceGcpAuthsInsert,
      TResourceGcpAuthsUpdate
    >;
    [TableName.ResourceKubernetesAuth]: KnexOriginal.CompositeTableType<
      TResourceKubernetesAuths,
      TResourceKubernetesAuthsInsert,
      TResourceKubernetesAuthsUpdate
    >;
    [TableName.GatewayPool]: KnexOriginal.CompositeTableType<TGatewayPools, TGatewayPoolsInsert, TGatewayPoolsUpdate>;
    [TableName.GatewayPoolMembership]: KnexOriginal.CompositeTableType<
      TGatewayPoolMemberships,
      TGatewayPoolMembershipsInsert,
      TGatewayPoolMembershipsUpdate
    >;
    [TableName.UserNotifications]: KnexOriginal.CompositeTableType<
      TUserNotifications,
      TUserNotificationsInsert,
      TUserNotificationsUpdate
    >;
    [TableName.KeyValueStore]: KnexOriginal.CompositeTableType<
      TKeyValueStore,
      TKeyValueStoreInsert,
      TKeyValueStoreUpdate
    >;
    [TableName.PamAccountTemplate]: KnexOriginal.CompositeTableType<
      TPamAccountTemplates,
      TPamAccountTemplatesInsert,
      TPamAccountTemplatesUpdate
    >;
    [TableName.PamFolder]: KnexOriginal.CompositeTableType<TPamFolders, TPamFoldersInsert, TPamFoldersUpdate>;
    [TableName.PamFolderNotificationConfig]: KnexOriginal.CompositeTableType<
      TPamFolderNotificationConfigs,
      TPamFolderNotificationConfigsInsert,
      TPamFolderNotificationConfigsUpdate
    >;
    [TableName.PamResource]: KnexOriginal.CompositeTableType<TPamResources, TPamResourcesInsert, TPamResourcesUpdate>;
    [TableName.PamResourceFavorite]: KnexOriginal.CompositeTableType<
      TPamResourceFavorites,
      TPamResourceFavoritesInsert,
      TPamResourceFavoritesUpdate
    >;
    [TableName.PamDomain]: KnexOriginal.CompositeTableType<TPamDomains, TPamDomainsInsert, TPamDomainsUpdate>;
    [TableName.PamAccount]: KnexOriginal.CompositeTableType<TPamAccounts, TPamAccountsInsert, TPamAccountsUpdate>;
    [TableName.AgentVaultAccessBundle]: KnexOriginal.CompositeTableType<
      TAgentVaultAccessBundles,
      TAgentVaultAccessBundlesInsert,
      TAgentVaultAccessBundlesUpdate
    >;
    [TableName.AgentVaultService]: KnexOriginal.CompositeTableType<
      TAgentVaultServices,
      TAgentVaultServicesInsert,
      TAgentVaultServicesUpdate
    >;
    [TableName.AgentVaultServiceCustomHeader]: KnexOriginal.CompositeTableType<
      TAgentVaultServiceCustomHeaders,
      TAgentVaultServiceCustomHeadersInsert,
      TAgentVaultServiceCustomHeadersUpdate
    >;
    [TableName.AgentVaultServiceSubstitution]: KnexOriginal.CompositeTableType<
      TAgentVaultServiceSubstitutions,
      TAgentVaultServiceSubstitutionsInsert,
      TAgentVaultServiceSubstitutionsUpdate
    >;
    [TableName.AgentVaultVariable]: KnexOriginal.CompositeTableType<
      TAgentVaultVariables,
      TAgentVaultVariablesInsert,
      TAgentVaultVariablesUpdate
    >;
    [TableName.AgentVaultPersonalValue]: KnexOriginal.CompositeTableType<
      TAgentVaultPersonalValues,
      TAgentVaultPersonalValuesInsert,
      TAgentVaultPersonalValuesUpdate
    >;
    [TableName.AgentVaultPersonalValueReference]: KnexOriginal.CompositeTableType<
      TAgentVaultPersonalValueReferences,
      TAgentVaultPersonalValueReferencesInsert,
      TAgentVaultPersonalValueReferencesUpdate
    >;
    [TableName.AgentVaultServiceVariableReference]: KnexOriginal.CompositeTableType<
      TAgentVaultServiceVariableReferences,
      TAgentVaultServiceVariableReferencesInsert,
      TAgentVaultServiceVariableReferencesUpdate
    >;
    [TableName.AgentVaultSession]: KnexOriginal.CompositeTableType<
      TAgentVaultSessions,
      TAgentVaultSessionsInsert,
      TAgentVaultSessionsUpdate
    >;
    [TableName.AgentVaultSessionAccessBundle]: KnexOriginal.CompositeTableType<
      TAgentVaultSessionAccessBundles,
      TAgentVaultSessionAccessBundlesInsert,
      TAgentVaultSessionAccessBundlesUpdate
    >;
    [TableName.AgentVaultSessionInlineService]: KnexOriginal.CompositeTableType<
      TAgentVaultSessionInlineServices,
      TAgentVaultSessionInlineServicesInsert,
      TAgentVaultSessionInlineServicesUpdate
    >;
    [TableName.AgentVaultSessionService]: KnexOriginal.CompositeTableType<
      TAgentVaultSessionServices,
      TAgentVaultSessionServicesInsert,
      TAgentVaultSessionServicesUpdate
    >;
    [TableName.AgentVaultSessionSkill]: KnexOriginal.CompositeTableType<
      TAgentVaultSessionSkills,
      TAgentVaultSessionSkillsInsert,
      TAgentVaultSessionSkillsUpdate
    >;
    [TableName.AgentVaultDelegation]: KnexOriginal.CompositeTableType<
      TAgentVaultDelegations,
      TAgentVaultDelegationsInsert,
      TAgentVaultDelegationsUpdate
    >;
    [TableName.AgentVaultDelegationSubject]: KnexOriginal.CompositeTableType<
      TAgentVaultDelegationSubjects,
      TAgentVaultDelegationSubjectsInsert,
      TAgentVaultDelegationSubjectsUpdate
    >;
    [TableName.AgentVaultProxy]: KnexOriginal.CompositeTableType<
      TAgentVaultProxies,
      TAgentVaultProxiesInsert,
      TAgentVaultProxiesUpdate
    >;
    [TableName.AgentVaultSessionLogConfig]: KnexOriginal.CompositeTableType<
      TAgentVaultSessionLogConfigs,
      TAgentVaultSessionLogConfigsInsert,
      TAgentVaultSessionLogConfigsUpdate
    >;
    [TableName.AgentVaultAllowedAppConfig]: KnexOriginal.CompositeTableType<
      TAgentVaultAllowedAppConfigs,
      TAgentVaultAllowedAppConfigsInsert,
      TAgentVaultAllowedAppConfigsUpdate
    >;
    [TableName.AgentVaultSessionStats]: KnexOriginal.CompositeTableType<
      TAgentVaultSessionStats,
      TAgentVaultSessionStatsInsert,
      TAgentVaultSessionStatsUpdate
    >;
    [TableName.AgentVaultHook]: KnexOriginal.CompositeTableType<
      TAgentVaultHooks,
      TAgentVaultHooksInsert,
      TAgentVaultHooksUpdate
    >;
    [TableName.AgentVaultSkill]: KnexOriginal.CompositeTableType<
      TAgentVaultSkills,
      TAgentVaultSkillsInsert,
      TAgentVaultSkillsUpdate
    >;
    [TableName.AgentVaultSkillVersion]: KnexOriginal.CompositeTableType<
      TAgentVaultSkillVersions,
      TAgentVaultSkillVersionsInsert,
      TAgentVaultSkillVersionsUpdate
    >;
    [TableName.AgentVaultAccessBundleService]: KnexOriginal.CompositeTableType<
      TAgentVaultAccessBundleServices,
      TAgentVaultAccessBundleServicesInsert,
      TAgentVaultAccessBundleServicesUpdate
    >;
    [TableName.AgentVaultAccessBundleSkill]: KnexOriginal.CompositeTableType<
      TAgentVaultAccessBundleSkills,
      TAgentVaultAccessBundleSkillsInsert,
      TAgentVaultAccessBundleSkillsUpdate
    >;
    [TableName.PamAccountPolicy]: KnexOriginal.CompositeTableType<
      TPamAccountPolicies,
      TPamAccountPoliciesInsert,
      TPamAccountPoliciesUpdate
    >;
    [TableName.PamDeviceVerification]: KnexOriginal.CompositeTableType<
      TPamDeviceVerifications,
      TPamDeviceVerificationsInsert,
      TPamDeviceVerificationsUpdate
    >;
    [TableName.PamSession]: KnexOriginal.CompositeTableType<TPamSessions, TPamSessionsInsert, TPamSessionsUpdate>;
    [TableName.PamSessionEventBatch]: KnexOriginal.CompositeTableType<
      TPamSessionEventBatches,
      TPamSessionEventBatchesInsert,
      TPamSessionEventBatchesUpdate
    >;
    [TableName.PamSessionEventChunk]: KnexOriginal.CompositeTableType<
      TPamSessionEventChunks,
      TPamSessionEventChunksInsert,
      TPamSessionEventChunksUpdate
    >;
    [TableName.PamProjectRecordingConfig]: KnexOriginal.CompositeTableType<
      TPamProjectRecordingConfigs,
      TPamProjectRecordingConfigsInsert,
      TPamProjectRecordingConfigsUpdate
    >;
    [TableName.PamDiscoverySource]: KnexOriginal.CompositeTableType<
      TPamDiscoverySources,
      TPamDiscoverySourcesInsert,
      TPamDiscoverySourcesUpdate
    >;
    [TableName.PamDiscoverySourceRun]: KnexOriginal.CompositeTableType<
      TPamDiscoverySourceRuns,
      TPamDiscoverySourceRunsInsert,
      TPamDiscoverySourceRunsUpdate
    >;
    [TableName.PamDiscoveredAccount]: KnexOriginal.CompositeTableType<
      TPamDiscoveredAccounts,
      TPamDiscoveredAccountsInsert,
      TPamDiscoveredAccountsUpdate
    >;
    [TableName.PamAccountDependency]: KnexOriginal.CompositeTableType<
      TPamAccountDependencies,
      TPamAccountDependenciesInsert,
      TPamAccountDependenciesUpdate
    >;
    [TableName.PamResourceRotationRule]: KnexOriginal.CompositeTableType<
      TPamResourceRotationRules,
      TPamResourceRotationRulesInsert,
      TPamResourceRotationRulesUpdate
    >;

    [TableName.Membership]: KnexOriginal.CompositeTableType<TMemberships, TMembershipsInsert, TMembershipsUpdate>;
    [TableName.MembershipRole]: KnexOriginal.CompositeTableType<
      TMembershipRoles,
      TMembershipRolesInsert,
      TMembershipRolesUpdate
    >;
    [TableName.Role]: KnexOriginal.CompositeTableType<TRoles, TRolesInsert, TRolesUpdate>;
    [TableName.AdditionalPrivilege]: KnexOriginal.CompositeTableType<
      TAdditionalPrivileges,
      TAdditionalPrivilegesInsert,
      TAdditionalPrivilegesUpdate
    >;
    [TableName.ExternalMigrationConfig]: KnexOriginal.CompositeTableType<
      TExternalMigrationConfigs,
      TExternalMigrationConfigsInsert,
      TExternalMigrationConfigsUpdate
    >;
    [TableName.WebAuthnCredential]: KnexOriginal.CompositeTableType<
      TWebauthnCredentials,
      TWebauthnCredentialsInsert,
      TWebauthnCredentialsUpdate
    >;
    [TableName.UserMfaRecoveryCode]: KnexOriginal.CompositeTableType<
      TUserMfaRecoveryCodes,
      TUserMfaRecoveryCodesInsert,
      TUserMfaRecoveryCodesUpdate
    >;
    [TableName.ApprovalPolicies]: KnexOriginal.CompositeTableType<
      TApprovalPolicies,
      TApprovalPoliciesInsert,
      TApprovalPoliciesUpdate
    >;
    [TableName.ApprovalPolicyBypassers]: KnexOriginal.CompositeTableType<
      TApprovalPolicyBypassers,
      TApprovalPolicyBypassersInsert,
      TApprovalPolicyBypassersUpdate
    >;
    [TableName.ApprovalPolicyAutoApprovalInputs]: KnexOriginal.CompositeTableType<
      TApprovalPolicyAutoApprovalInputs,
      TApprovalPolicyAutoApprovalInputsInsert,
      TApprovalPolicyAutoApprovalInputsUpdate
    >;
    [TableName.ApprovalPolicyAutoApprovalRules]: KnexOriginal.CompositeTableType<
      TApprovalPolicyAutoApprovalRules,
      TApprovalPolicyAutoApprovalRulesInsert,
      TApprovalPolicyAutoApprovalRulesUpdate
    >;
    [TableName.ApprovalPolicyAutoApprovalConditions]: KnexOriginal.CompositeTableType<
      TApprovalPolicyAutoApprovalConditions,
      TApprovalPolicyAutoApprovalConditionsInsert,
      TApprovalPolicyAutoApprovalConditionsUpdate
    >;
    [TableName.ApprovalPolicyAutoApprovalConditionContexts]: KnexOriginal.CompositeTableType<
      TApprovalPolicyAutoApprovalConditionContexts,
      TApprovalPolicyAutoApprovalConditionContextsInsert,
      TApprovalPolicyAutoApprovalConditionContextsUpdate
    >;
    [TableName.ApprovalPolicySecretEnvironment]: KnexOriginal.CompositeTableType<
      TApprovalPolicySecretEnvironments,
      TApprovalPolicySecretEnvironmentsInsert,
      TApprovalPolicySecretEnvironmentsUpdate
    >;
    [TableName.ApprovalPolicyStepApprovers]: KnexOriginal.CompositeTableType<
      TApprovalPolicyStepApprovers,
      TApprovalPolicyStepApproversInsert,
      TApprovalPolicyStepApproversUpdate
    >;
    [TableName.ApprovalPolicySteps]: KnexOriginal.CompositeTableType<
      TApprovalPolicySteps,
      TApprovalPolicyStepsInsert,
      TApprovalPolicyStepsUpdate
    >;
    [TableName.ApprovalRequestApprovals]: KnexOriginal.CompositeTableType<
      TApprovalRequestApprovals,
      TApprovalRequestApprovalsInsert,
      TApprovalRequestApprovalsUpdate
    >;
    [TableName.ApprovalRequestGrants]: KnexOriginal.CompositeTableType<
      TApprovalRequestGrants,
      TApprovalRequestGrantsInsert,
      TApprovalRequestGrantsUpdate
    >;
    [TableName.ApprovalRequestStepEligibleApprovers]: KnexOriginal.CompositeTableType<
      TApprovalRequestStepEligibleApprovers,
      TApprovalRequestStepEligibleApproversInsert,
      TApprovalRequestStepEligibleApproversUpdate
    >;
    [TableName.ApprovalRequestSteps]: KnexOriginal.CompositeTableType<
      TApprovalRequestSteps,
      TApprovalRequestStepsInsert,
      TApprovalRequestStepsUpdate
    >;
    [TableName.ApprovalRequests]: KnexOriginal.CompositeTableType<
      TApprovalRequests,
      TApprovalRequestsInsert,
      TApprovalRequestsUpdate
    >;
    [TableName.SecretChangeRequests]: KnexOriginal.CompositeTableType<
      TSecretChangeRequests,
      TSecretChangeRequestsInsert,
      TSecretChangeRequestsUpdate
    >;
    [TableName.SecretImportVersion]: KnexOriginal.CompositeTableType<
      TSecretImportVersions,
      TSecretImportVersionsInsert,
      TSecretImportVersionsUpdate
    >;
    [TableName.SecretChangeRequestImportVersion]: KnexOriginal.CompositeTableType<
      TSecretChangeRequestImportVersions,
      TSecretChangeRequestImportVersionsInsert,
      TSecretChangeRequestImportVersionsUpdate
    >;
    [TableName.DelegatedApprovalPolicies]: KnexOriginal.CompositeTableType<
      TDelegatedApprovalPolicies,
      TDelegatedApprovalPoliciesInsert,
      TDelegatedApprovalPoliciesUpdate
    >;
    [TableName.DelegatedApprovalRequests]: KnexOriginal.CompositeTableType<
      TDelegatedApprovalRequests,
      TDelegatedApprovalRequestsInsert,
      TDelegatedApprovalRequestsUpdate
    >;
    [TableName.PkiCertificatePolicy]: KnexOriginal.CompositeTableType<
      TPkiCertificatePolicies,
      TPkiCertificatePoliciesInsert,
      TPkiCertificatePoliciesUpdate
    >;
    [TableName.OrganizationAsset]: KnexOriginal.CompositeTableType<
      TOrganizationAssets,
      TOrganizationAssetsInsert,
      TOrganizationAssetsUpdate
    >;

    [TableName.AppConnectionCredentialRotation]: KnexOriginal.CompositeTableType<
      TAppConnectionCredentialRotations,
      TAppConnectionCredentialRotationsInsert,
      TAppConnectionCredentialRotationsUpdate
    >;
    [TableName.CaSigningConfig]: KnexOriginal.CompositeTableType<
      TCaSigningConfigs,
      TCaSigningConfigsInsert,
      TCaSigningConfigsUpdate
    >;
    [TableName.CertificateCleanupConfig]: KnexOriginal.CompositeTableType<
      TCertificateCleanupConfigs,
      TCertificateCleanupConfigsInsert,
      TCertificateCleanupConfigsUpdate
    >;
    [TableName.CertificateInventoryView]: KnexOriginal.CompositeTableType<
      TCertificateInventoryViews,
      TCertificateInventoryViewsInsert,
      TCertificateInventoryViewsUpdate
    >;
    [TableName.SecretValidationRule]: KnexOriginal.CompositeTableType<
      TSecretValidationRules,
      TSecretValidationRulesInsert,
      TSecretValidationRulesUpdate
    >;
    [TableName.IacProjectSettings]: KnexOriginal.CompositeTableType<
      TIacProjectSettings,
      TIacProjectSettingsInsert,
      TIacProjectSettingsUpdate
    >;
    [TableName.IacVcsConnection]: KnexOriginal.CompositeTableType<
      TIacVcsConnections,
      TIacVcsConnectionsInsert,
      TIacVcsConnectionsUpdate
    >;
    [TableName.IacStack]: KnexOriginal.CompositeTableType<TIacStacks, TIacStacksInsert, TIacStacksUpdate>;
    [TableName.IacVariable]: KnexOriginal.CompositeTableType<TIacVariables, TIacVariablesInsert, TIacVariablesUpdate>;
    [TableName.IacRun]: KnexOriginal.CompositeTableType<TIacRuns, TIacRunsInsert, TIacRunsUpdate>;
    [TableName.IacRunJob]: KnexOriginal.CompositeTableType<TIacRunJobs, TIacRunJobsInsert, TIacRunJobsUpdate>;
    [TableName.IacRunLog]: KnexOriginal.CompositeTableType<TIacRunLogs, TIacRunLogsInsert, TIacRunLogsUpdate>;
    [TableName.IacStateVersion]: KnexOriginal.CompositeTableType<
      TIacStateVersions,
      TIacStateVersionsInsert,
      TIacStateVersionsUpdate
    >;
  }
}
