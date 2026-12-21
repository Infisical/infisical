import { RuleViolationError } from "@app/domains/lib/errors";

import { Plan, PlanLimit } from "./plan";

export enum ResourceLimit {
  ProjectsPerOrg = "projectsPerOrg",
  TagsPerProject = "tagsPerProject",
  ImportsPerFolder = "importsPerFolder",
  SecretSyncsPerProject = "secretSyncsPerProject",
  SecretRotationsPerProject = "secretRotationsPerProject",
  WebhooksPerProject = "webhooksPerProject",
  ServiceTokensPerProject = "serviceTokensPerProject",
  IntegrationAuthsPerProject = "integrationAuthsPerProject",
  ApprovalPoliciesPerEnvironment = "approvalPoliciesPerEnvironment",
  ProjectTemplatesPerOrg = "projectTemplatesPerOrg",
  SecretValidationRulesPerEnvironment = "secretValidationRulesPerEnvironment",
  FoldersPerEnvironment = "foldersPerEnvironment",
  PamFoldersPerOrg = "pamFoldersPerOrg",
  PamAccountsPerFolder = "pamAccountsPerFolder",
  PamAccountTemplatesPerOrg = "pamAccountTemplatesPerOrg",
  PamDiscoverySourcesPerOrg = "pamDiscoverySourcesPerOrg",
  PamMembersPerFolder = "pamMembersPerFolder",
  PamMembersPerAccount = "pamMembersPerAccount",
  PamPendingAccessRequestsPerUser = "pamPendingAccessRequestsPerUser",
  PamPostgresRecordingStorageGbPerOrg = "pamPostgresRecordingStorageGbPerOrg",
  PamActivePostgresRecordingSessionsPerOrg = "pamActivePostgresRecordingSessionsPerOrg",
  PamDiscoveredAccountsPerSource = "pamDiscoveredAccountsPerSource",
  PamDependenciesPerAccount = "pamDependenciesPerAccount",
  PamCliSessionsPerUser = "pamCliSessionsPerUser",
  SubOrgsPerOrg = "subOrgsPerOrg",
  UniversalAuthClientSecretsPerIdentity = "universalAuthClientSecretsPerIdentity",
  TokenAuthTokensPerIdentity = "tokenAuthTokensPerIdentity",
  GroupsPerOrg = "groupsPerOrg",
  OrgRolesPerOrg = "orgRolesPerOrg",
  ProjectRolesPerProject = "projectRolesPerProject",
  PrivilegesPerMembership = "privilegesPerMembership",
  GroupMembershipsPerProject = "groupMembershipsPerProject",
  ScimTokensPerOrg = "scimTokensPerOrg",
  LdapGroupMapsPerConfig = "ldapGroupMapsPerConfig",
  EmailDomainsPerOrg = "emailDomainsPerOrg",
  OauthClientsPerOrg = "oauthClientsPerOrg",
  WorkflowIntegrationsPerOrg = "workflowIntegrationsPerOrg",
  IncidentContactsPerOrg = "incidentContactsPerOrg",
  IdentityAuthTemplatesPerOrg = "identityAuthTemplatesPerOrg",
  ExternalKmsPerOrg = "externalKmsPerOrg",
  AppConnectionsPerOrg = "appConnectionsPerOrg",
  GatewaysPerOrg = "gatewaysPerOrg",
  GatewayPoolsPerOrg = "gatewayPoolsPerOrg",
  RelaysPerOrg = "relaysPerOrg",
  TrustedIpsPerProject = "trustedIpsPerProject",
  AlertsPerScope = "alertsPerScope",
  PkiApplicationsPerOrg = "pkiApplicationsPerOrg",
  PkiCertificateProfilesPerOrg = "pkiCertificateProfilesPerOrg",
  PkiCertificatePoliciesPerOrg = "pkiCertificatePoliciesPerOrg",
  PkiSyncsPerOrg = "pkiSyncsPerOrg",
  PkiSignersPerOrg = "pkiSignersPerOrg",
  PkiDiscoveryJobsPerOrg = "pkiDiscoveryJobsPerOrg",
  PkiApprovalPoliciesPerOrg = "pkiApprovalPoliciesPerOrg",
  PkiMembersPerApplication = "pkiMembersPerApplication",
  PkiPendingCertificateRequestsPerOrg = "pkiPendingCertificateRequestsPerOrg",
  PkiCertificatesPerApplication = "pkiCertificatesPerApplication"
}

const PLAN_LIMITS: Record<ResourceLimit, PlanLimit> = {
  [ResourceLimit.ProjectsPerOrg]: PlanLimit.SecretsProjectsPerOrg,
  [ResourceLimit.TagsPerProject]: PlanLimit.SecretsTagsPerProject,
  [ResourceLimit.ImportsPerFolder]: PlanLimit.SecretsImportsPerFolder,
  [ResourceLimit.SecretSyncsPerProject]: PlanLimit.SecretsSyncsPerProject,
  [ResourceLimit.SecretRotationsPerProject]: PlanLimit.SecretsRotationsPerProject,
  [ResourceLimit.WebhooksPerProject]: PlanLimit.SecretsWebhooksPerProject,
  [ResourceLimit.ServiceTokensPerProject]: PlanLimit.SecretsServiceTokensPerProject,
  [ResourceLimit.IntegrationAuthsPerProject]: PlanLimit.SecretsIntegrationAuthsPerProject,
  [ResourceLimit.ApprovalPoliciesPerEnvironment]: PlanLimit.SecretsApprovalPoliciesPerEnvironment,
  [ResourceLimit.ProjectTemplatesPerOrg]: PlanLimit.SecretsProjectTemplatesPerOrg,
  [ResourceLimit.SecretValidationRulesPerEnvironment]: PlanLimit.SecretsValidationRulesPerEnvironment,
  [ResourceLimit.FoldersPerEnvironment]: PlanLimit.SecretsFoldersPerEnvironment,
  [ResourceLimit.PamFoldersPerOrg]: PlanLimit.PamFoldersPerOrg,
  [ResourceLimit.PamAccountsPerFolder]: PlanLimit.PamAccountsPerFolder,
  [ResourceLimit.PamAccountTemplatesPerOrg]: PlanLimit.PamAccountTemplatesPerOrg,
  [ResourceLimit.PamDiscoverySourcesPerOrg]: PlanLimit.PamDiscoverySourcesPerOrg,
  [ResourceLimit.PamMembersPerFolder]: PlanLimit.PamMembersPerFolder,
  [ResourceLimit.PamMembersPerAccount]: PlanLimit.PamMembersPerAccount,
  [ResourceLimit.PamPendingAccessRequestsPerUser]: PlanLimit.PamPendingAccessRequestsPerUser,
  [ResourceLimit.PamPostgresRecordingStorageGbPerOrg]: PlanLimit.PamPostgresRecordingStorageGbPerOrg,
  [ResourceLimit.PamActivePostgresRecordingSessionsPerOrg]: PlanLimit.PamActivePostgresRecordingSessionsPerOrg,
  [ResourceLimit.PamDiscoveredAccountsPerSource]: PlanLimit.PamDiscoveredAccountsPerSource,
  [ResourceLimit.PamDependenciesPerAccount]: PlanLimit.PamDependenciesPerAccount,
  [ResourceLimit.PamCliSessionsPerUser]: PlanLimit.PamCliSessionsPerUser,
  [ResourceLimit.SubOrgsPerOrg]: PlanLimit.PlatformSubOrgsPerOrg,
  [ResourceLimit.UniversalAuthClientSecretsPerIdentity]: PlanLimit.PlatformUniversalAuthClientSecretsPerIdentity,
  [ResourceLimit.TokenAuthTokensPerIdentity]: PlanLimit.PlatformTokenAuthTokensPerIdentity,
  [ResourceLimit.GroupsPerOrg]: PlanLimit.PlatformGroupsPerOrg,
  [ResourceLimit.OrgRolesPerOrg]: PlanLimit.PlatformOrgRolesPerOrg,
  [ResourceLimit.ProjectRolesPerProject]: PlanLimit.PlatformProjectRolesPerProject,
  [ResourceLimit.PrivilegesPerMembership]: PlanLimit.PlatformPrivilegesPerMembership,
  [ResourceLimit.GroupMembershipsPerProject]: PlanLimit.PlatformGroupMembershipsPerProject,
  [ResourceLimit.ScimTokensPerOrg]: PlanLimit.PlatformScimTokensPerOrg,
  [ResourceLimit.LdapGroupMapsPerConfig]: PlanLimit.PlatformLdapGroupMapsPerConfig,
  [ResourceLimit.EmailDomainsPerOrg]: PlanLimit.PlatformEmailDomainsPerOrg,
  [ResourceLimit.OauthClientsPerOrg]: PlanLimit.PlatformOauthClientsPerOrg,
  [ResourceLimit.WorkflowIntegrationsPerOrg]: PlanLimit.PlatformWorkflowIntegrationsPerOrg,
  [ResourceLimit.IncidentContactsPerOrg]: PlanLimit.PlatformIncidentContactsPerOrg,
  [ResourceLimit.IdentityAuthTemplatesPerOrg]: PlanLimit.PlatformIdentityAuthTemplatesPerOrg,
  [ResourceLimit.ExternalKmsPerOrg]: PlanLimit.PlatformExternalKmsPerOrg,
  [ResourceLimit.AppConnectionsPerOrg]: PlanLimit.PlatformAppConnectionsPerOrg,
  [ResourceLimit.GatewaysPerOrg]: PlanLimit.PlatformGatewaysPerOrg,
  [ResourceLimit.GatewayPoolsPerOrg]: PlanLimit.PlatformGatewayPoolsPerOrg,
  [ResourceLimit.RelaysPerOrg]: PlanLimit.PlatformRelaysPerOrg,
  [ResourceLimit.TrustedIpsPerProject]: PlanLimit.PlatformTrustedIpsPerProject,
  [ResourceLimit.AlertsPerScope]: PlanLimit.PlatformAlertsPerScope,
  [ResourceLimit.PkiApplicationsPerOrg]: PlanLimit.PkiApplicationsPerOrg,
  [ResourceLimit.PkiCertificateProfilesPerOrg]: PlanLimit.PkiCertificateProfilesPerOrg,
  [ResourceLimit.PkiCertificatePoliciesPerOrg]: PlanLimit.PkiCertificatePoliciesPerOrg,
  [ResourceLimit.PkiSyncsPerOrg]: PlanLimit.PkiSyncsPerOrg,
  [ResourceLimit.PkiSignersPerOrg]: PlanLimit.PkiSignersPerOrg,
  [ResourceLimit.PkiDiscoveryJobsPerOrg]: PlanLimit.PkiDiscoveryJobsPerOrg,
  [ResourceLimit.PkiApprovalPoliciesPerOrg]: PlanLimit.PkiApprovalPoliciesPerOrg,
  [ResourceLimit.PkiMembersPerApplication]: PlanLimit.PkiMembersPerApplication,
  [ResourceLimit.PkiPendingCertificateRequestsPerOrg]: PlanLimit.PkiPendingCertificateRequestsPerOrg,
  [ResourceLimit.PkiCertificatesPerApplication]: PlanLimit.PkiCertificatesPerApplication
};

// Caps so one tenant can't fill the DB. Plan-driven on Cloud only, self-hosted gets none().
export class ResourceLimits {
  private constructor(private readonly plan: Plan | null) {}

  static none(): ResourceLimits {
    return new ResourceLimits(null);
  }

  static fromPlan(plan: Plan): ResourceLimits {
    return new ResourceLimits(plan);
  }

  // Null means uncapped, so callers can skip the count query.
  max(limit: ResourceLimit): number | null {
    return this.plan ? this.plan.limit(PLAN_LIMITS[limit]) : null;
  }

  exceededCap(limit: ResourceLimit, used: number, adding = 1): number | null {
    const cap = this.max(limit);
    return cap !== null && used + adding > cap ? cap : null;
  }

  // `describe` builds the whole message so each call site can name the resource and the way out.
  assertWithin({
    limit,
    used,
    adding = 1,
    describe
  }: {
    limit: ResourceLimit;
    used: number;
    adding?: number;
    describe: (max: number) => string;
  }): void {
    const cap = this.exceededCap(limit, used, adding);
    if (cap === null) return;
    throw new RuleViolationError({
      name: "ResourceLimitExceeded",
      message: describe(cap),
      details: { limit, max: cap, used, adding }
    });
  }
}
