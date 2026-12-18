import { Knex } from "knex";

import { Plan, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";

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

export type TResourceLimits = {
  max: (limit: ResourceLimit) => number | null;
  // `describe` receives the cap and returns the whole message, so each call site can name the resource and the
  // way out in its own words.
  assertWithin: (args: {
    limit: ResourceLimit;
    used: number;
    adding?: number;
    describe: (max: number) => string;
  }) => void;
};

const resourceLimitsFromPlan = (plan: Plan | null): TResourceLimits => {
  const max = (limit: ResourceLimit) => (plan ? plan.limit(PLAN_LIMITS[limit]) : null);
  return {
    max,
    assertWithin: ({ limit, used, adding = 1, describe }) => {
      const cap = max(limit);
      if (cap !== null && used + adding > cap) {
        throw new BadRequestError({
          name: "ResourceLimitExceeded",
          message: describe(cap),
          details: { limit, max: cap, used, adding }
        });
      }
    }
  };
};

export const NO_RESOURCE_LIMITS = resourceLimitsFromPlan(null);

export const resourceLimitsForPlan = (plan: Plan): TResourceLimits =>
  getConfig().isCloud ? resourceLimitsFromPlan(plan) : NO_RESOURCE_LIMITS;

export const getResourceLimits = async (
  licenseService: Pick<TLicenseService, "getPlan">,
  orgId: string
): Promise<TResourceLimits> => {
  if (!getConfig().isCloud) return NO_RESOURCE_LIMITS;
  return resourceLimitsFromPlan(await licenseService.getPlan(orgId));
};

export const countOnPrimary = (
  dal: { transaction: <T>(cb: (tx: Knex) => Promise<T>) => Promise<T> },
  count: (tx: Knex) => Promise<number>
) => dal.transaction(count);
