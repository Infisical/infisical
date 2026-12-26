import { describe, expect, test } from "vitest";

import { TInstanceFeatures } from "../../../ce/models/instance-entitlements";
import { entitlementsResponseSchema, TEntitlementsResponse } from "../../../ce/services/helpers/license-server-types";
import { applyEntitlements, cloudPlanFeatures } from "./entitlement-projection";

const makeBase = (overrides: Partial<Record<keyof TInstanceFeatures, unknown>>): TInstanceFeatures =>
  ({ rateLimits: { readLimit: 0, writeLimit: 0, secretsLimit: 0, orgLimit: null }, ...overrides }) as TInstanceFeatures;

const makeEntitlements = (features: TEntitlementsResponse["features"]): TEntitlementsResponse =>
  ({ features }) as TEntitlementsResponse;

describe("applyEntitlements", () => {
  test("overlays a present v2 feature onto the base TInstanceFeatures field", () => {
    const plan = applyEntitlements(makeBase({ rbac: false }), makeEntitlements({ rbac: { value: true } }));
    expect(plan.rbac).toBe(true);
  });

  test("keeps the base value when v2 omits the key", () => {
    const plan = applyEntitlements(makeBase({ rbac: true }), makeEntitlements({}));
    expect(plan.rbac).toBe(true);
  });

  test("projects a nested rateLimits field via its dotted v1Field", () => {
    const plan = applyEntitlements(makeBase({}), makeEntitlements({ read_rate_limit: { value: 500 } }));
    expect(plan.rateLimits.readLimit).toBe(500);
  });

  test("projects the org rate limit, and leaves it null when the license has none", () => {
    const withLimit = applyEntitlements(makeBase({}), makeEntitlements({ org_rate_limit: { value: 2000 } }));
    expect(withLimit.rateLimits.orgLimit).toBe(2000);
    expect(applyEntitlements(makeBase({}), makeEntitlements({})).rateLimits.orgLimit).toBeNull();
  });

  test("turns a feature on through a legacy registry key the current key leaves off", () => {
    const plan = applyEntitlements(
      makeBase({ pamEnterpriseAlerting: false }),
      makeEntitlements({ pam_enterprise_alerting: { value: false }, pam_slack_notifications: { value: true } })
    );
    expect(plan.pamEnterpriseAlerting).toBe(true);
  });

  test("does not mutate the passed base", () => {
    const base = makeBase({ rbac: false });
    applyEntitlements(base, makeEntitlements({ rbac: { value: true } }));
    expect(base.rbac).toBe(false);
  });
});

describe("applyEntitlements notices", () => {
  const trialPaymentFailed = {
    type: "trial_payment_failed",
    product_key: "secrets_management",
    trial_plan_key: "enterprise",
    access_ends_at: "2026-11-04T10:00:00Z",
    next_attempt_at: "2026-10-08T10:00:00Z",
    cause: "payment_action_required"
  };

  const projectNotices = (notices: unknown[]) =>
    applyEntitlements(makeBase({}), { features: {}, notices } as unknown as TEntitlementsResponse).notices;

  test("projects a trial_payment_failed notice into camelCase", () => {
    expect(projectNotices([trialPaymentFailed])).toEqual([
      {
        type: "trial_payment_failed",
        productKey: "secrets_management",
        trialPlanKey: "enterprise",
        accessEndsAt: "2026-11-04T10:00:00Z",
        nextAttemptAt: "2026-10-08T10:00:00Z",
        cause: "payment_action_required"
      }
    ]);
  });

  test("keeps a null next_attempt_at and absent optional fields as null", () => {
    const { type, product_key: productKey, access_ends_at: accessEndsAt } = trialPaymentFailed;
    const minimalNotice = { type, product_key: productKey, access_ends_at: accessEndsAt, next_attempt_at: null };
    expect(projectNotices([minimalNotice])).toEqual([
      expect.objectContaining({ trialPlanKey: null, nextAttemptAt: null, cause: null })
    ]);
  });

  test("projects a subscription_payment_failed notice", () => {
    expect(
      projectNotices([
        { type: "subscription_payment_failed", cause: "payment_action_required", since: "2026-11-20T10:00:00Z" },
        { type: "subscription_payment_failed" }
      ])
    ).toEqual([
      { type: "subscription_payment_failed", cause: "payment_action_required", since: "2026-11-20T10:00:00Z" },
      { type: "subscription_payment_failed", cause: null, since: null }
    ]);
  });

  test("drops unknown and malformed notices without failing the rest", () => {
    const notices = projectNotices([
      { type: "usage_over_limit", product_key: "pam" },
      { ...trialPaymentFailed, access_ends_at: "not-a-date" },
      trialPaymentFailed
    ]);
    expect(notices).toHaveLength(1);
  });

  test("a non-array notices payload parses as no notices", () => {
    const parsed = entitlementsResponseSchema.parse({ features: {}, notices: "oops" });
    expect(parsed.notices).toEqual([]);
  });
});

const entitlements = (features: TEntitlementsResponse["features"]) =>
  ({ slug: null, features, products: [] }) as unknown as TEntitlementsResponse;

const cloudPlan = (features: TEntitlementsResponse["features"]) => {
  const ent = entitlements(features);
  return cloudPlanFeatures(ent);
};

describe("cloud plan defaults for session log default storage", () => {
  test("is on when the License Server doesn't send the key", () => {
    expect(cloudPlan({}).agentVaultManagedStorage).toBe(true);
  });

  test("is on when the License Server sends its default, even an off one", () => {
    const plan = cloudPlan({ agent_vault_managed_storage: { value: false, source: "default" } });
    expect(plan.agentVaultManagedStorage).toBe(true);
  });

  test("is off when the org's plan turns it off", () => {
    const plan = cloudPlan({ agent_vault_managed_storage: { value: false, source: "plan" } });
    expect(plan.agentVaultManagedStorage).toBe(false);
  });

  test("is off when an override turns it off", () => {
    const plan = cloudPlan({ agent_vault_managed_storage: { value: false, source: "override" } });
    expect(plan.agentVaultManagedStorage).toBe(false);
  });

  test("is on when the License Server doesn't say where the value came from", () => {
    expect(cloudPlan({ agent_vault_managed_storage: { value: false } }).agentVaultManagedStorage).toBe(true);
  });

  test("is on in the stand-in plan used while the License Server can't be reached", () => {
    expect(cloudPlanFeatures(null).agentVaultManagedStorage).toBe(true);
  });
});

describe("cloud plan Secrets Management resource caps", () => {
  test("take the org's value from the License Server", () => {
    expect(cloudPlan({ secrets_projects_per_org_limit: { value: 1000 } }).secretsProjectsPerOrgLimit).toBe(1000);
  });

  test("are lifted when the License Server sends null", () => {
    expect(cloudPlan({ secrets_tags_per_project_limit: { value: null } }).secretsTagsPerProjectLimit).toBeNull();
  });

  test("are absent when the License Server doesn't send the key", () => {
    expect(cloudPlan({}).secretsProjectsPerOrgLimit).toBeUndefined();
  });

  test("reads the folders-per-environment cap from secrets_folders_per_environment_limit", () => {
    expect(
      cloudPlan({ secrets_folders_per_environment_limit: { value: 25000 } }).secretsFoldersPerEnvironmentLimit
    ).toBe(25000);
    expect(
      cloudPlan({ secrets_folders_per_environment_limit: { value: null } }).secretsFoldersPerEnvironmentLimit
    ).toBe(null);
  });

  test("are absent in the stand-in plan used while the License Server can't be reached", () => {
    expect(cloudPlanFeatures(null).secretsWebhooksPerProjectLimit).toBeUndefined();
  });
});

describe("cloud plan PAM resource caps", () => {
  const PAM_CAPS = [
    ["pam_folders_per_org_limit", "pamFoldersPerOrgLimit"],
    ["pam_accounts_per_folder_limit", "pamAccountsPerFolderLimit"],
    ["pam_account_templates_per_org_limit", "pamAccountTemplatesPerOrgLimit"],
    ["pam_discovery_sources_per_org_limit", "pamDiscoverySourcesPerOrgLimit"],
    ["pam_members_per_folder_limit", "pamMembersPerFolderLimit"],
    ["pam_members_per_account_limit", "pamMembersPerAccountLimit"],
    ["pam_pending_access_requests_per_user_limit", "pamPendingAccessRequestsPerUserLimit"],
    ["pam_postgres_recording_storage_gb_per_org_limit", "pamPostgresRecordingStorageGbPerOrgLimit"],
    ["pam_active_postgres_recording_sessions_per_org_limit", "pamActivePostgresRecordingSessionsPerOrgLimit"],
    ["pam_discovered_accounts_per_source_limit", "pamDiscoveredAccountsPerSourceLimit"],
    ["pam_dependencies_per_account_limit", "pamDependenciesPerAccountLimit"],
    ["pam_cli_sessions_per_user_limit", "pamCliSessionsPerUserLimit"]
  ] as const;

  test.each(PAM_CAPS)("%s takes the org's value from the License Server", (key, field) => {
    expect(cloudPlan({ [key]: { value: 250 } })[field]).toBe(250);
  });

  test.each(PAM_CAPS)("%s is lifted when the License Server sends null", (key, field) => {
    expect(cloudPlan({ [key]: { value: null } })[field]).toBeNull();
  });

  test.each(PAM_CAPS)("%s is absent when the License Server doesn't send it", (_key, field) => {
    expect(cloudPlan({})[field]).toBeUndefined();
    expect(cloudPlanFeatures(null)[field]).toBeUndefined();
  });
});

describe("cloud plan platform resource caps", () => {
  test("take the org's value from the License Server", () => {
    expect(cloudPlan({ platform_groups_per_org_limit: { value: 1000 } }).platformGroupsPerOrgLimit).toBe(1000);
  });

  test("are lifted when the License Server sends null", () => {
    expect(
      cloudPlan({ platform_app_connections_per_org_limit: { value: null } }).platformAppConnectionsPerOrgLimit
    ).toBeNull();
  });

  test("are absent when the License Server doesn't send the key", () => {
    expect(cloudPlan({}).platformGroupsPerOrgLimit).toBeUndefined();
  });
});

describe("cloud plan PKI resource caps", () => {
  const PKI_CAPS = [
    ["pki_applications_per_org_limit", "pkiApplicationsPerOrgLimit"],
    ["pki_certificate_profiles_per_org_limit", "pkiCertificateProfilesPerOrgLimit"],
    ["pki_certificate_policies_per_org_limit", "pkiCertificatePoliciesPerOrgLimit"],
    ["pki_syncs_per_org_limit", "pkiSyncsPerOrgLimit"],
    ["pki_signers_per_org_limit", "pkiSignersPerOrgLimit"],
    ["pki_approval_policies_per_org_limit", "pkiApprovalPoliciesPerOrgLimit"],
    ["pki_members_per_application_limit", "pkiMembersPerApplicationLimit"],
    ["pki_pending_certificate_requests_per_org_limit", "pkiPendingCertificateRequestsPerOrgLimit"],
    ["pki_certificates_per_application_limit", "pkiCertificatesPerApplicationLimit"]
  ] as const;

  test.each(PKI_CAPS)("%s takes the org's value from the License Server", (key, field) => {
    expect(cloudPlan({ [key]: { value: 250 } })[field]).toBe(250);
  });

  test.each(PKI_CAPS)("%s is lifted when the License Server sends null", (key, field) => {
    expect(cloudPlan({ [key]: { value: null } })[field]).toBeNull();
  });

  test.each(PKI_CAPS)("%s is absent when the License Server doesn't send it", (_key, field) => {
    expect(cloudPlan({})[field]).toBeUndefined();
    expect(cloudPlanFeatures(null)[field]).toBeUndefined();
  });

  test("discovery jobs take the org's value or null from the License Server", () => {
    expect(cloudPlan({ pki_discovery_jobs_per_org_limit: { value: 250 } }).pkiDiscoveryJobsPerOrgLimit).toBe(250);
    expect(cloudPlan({ pki_discovery_jobs_per_org_limit: { value: null } }).pkiDiscoveryJobsPerOrgLimit).toBeNull();
  });

  test("discovery jobs keep the cloud cap of 50 when the License Server doesn't send it", () => {
    expect(cloudPlan({}).pkiDiscoveryJobsPerOrgLimit).toBe(50);
    expect(cloudPlanFeatures(null).pkiDiscoveryJobsPerOrgLimit).toBe(50);
  });
});
