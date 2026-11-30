import { ProjectType } from "@app/db/schemas";

import { PROJECT_PRODUCT_POLICIES, projectProductPolicy } from "./project-product-policies";

describe("Project product policies", () => {
  // The admin/member-only set is a contract: a product missing from it silently accepts a role that its permission
  // resolver then upgrades to the member rule set.
  test.each([
    [ProjectType.CertificateManager, true],
    [ProjectType.PAM, true],
    [ProjectType.AgentVault, true],
    [ProjectType.SecretManager, false],
    [ProjectType.KMS, false],
    [ProjectType.SecretScanning, false]
  ])("should make %s admin/member only: %s", (type, adminMemberOnly) => {
    expect(PROJECT_PRODUCT_POLICIES[type].roles.adminMemberOnly).toBe(adminMemberOnly);
  });

  test("should refuse creating, updating and deleting a PAM project with the messages callers have always seen", () => {
    const { create, update, delete: del } = PROJECT_PRODUCT_POLICIES[ProjectType.PAM];

    expect(create).toEqual({
      allowed: false,
      refusal:
        "Privileged Access Manager projects cannot be created directly. One is created for your organization automatically."
    });
    expect(update).toEqual({
      allowed: false,
      refusal: "Privileged Access Manager is managed for your organization and cannot be renamed or reconfigured here."
    });
    expect(del).toEqual({ allowed: false, refusal: "Privileged Access Manager projects cannot be deleted." });
  });

  test("should refuse templates on Agent Vault and give it no default environments", () => {
    expect(PROJECT_PRODUCT_POLICIES[ProjectType.AgentVault].create).toMatchObject({
      allowed: true,
      templateRefusal: "Agent Vault projects don't use project templates",
      defaultEnvironments: false
    });
  });

  test("should limit Secret Scanning to one project per org on create", () => {
    expect(PROJECT_PRODUCT_POLICIES[ProjectType.SecretScanning].create).toMatchObject({
      onePerOrgRefusal: "Secret Scanning is limited to one project per organization at this time."
    });
  });

  test("should let only admins change Certificate Manager settings", () => {
    expect(PROJECT_PRODUCT_POLICIES[ProjectType.CertificateManager].update).toEqual({
      allowed: true,
      adminOnlyRefusal: "Only admins can update Certificate Manager project settings"
    });
  });

  test("should give only Secrets Management a grace period, the plan's project limit and paid temporary access", () => {
    const flags = Object.entries(PROJECT_PRODUCT_POLICIES).filter(
      ([, policy]) => policy.gracePeriod || policy.countsTowardPlanLimit || policy.temporaryAccessNeedsPlan
    );

    expect(flags.map(([type]) => type)).toEqual([ProjectType.SecretManager]);
    expect(PROJECT_PRODUCT_POLICIES[ProjectType.SecretManager]).toMatchObject({
      gracePeriod: true,
      countsTowardPlanLimit: true,
      temporaryAccessNeedsPlan: true
    });
  });

  test("should name the project, not the product, when an Agent Vault project must keep an admin", () => {
    expect(PROJECT_PRODUCT_POLICIES[ProjectType.AgentVault].roles.retainRefusalSubject).toBe("This project");
    expect(PROJECT_PRODUCT_POLICIES[ProjectType.PAM].roles.retainRefusalSubject).toBe("Privileged Access Manager");
  });

  test("should apply no product rule to a type outside the enum", () => {
    const policy = projectProductPolicy("legacy-type");

    expect(policy.create).toMatchObject({ allowed: true, templateRefusal: null, onePerOrgRefusal: null });
    expect(policy.update).toEqual({ allowed: true, adminOnlyRefusal: null });
    expect(policy.delete).toEqual({ allowed: true });
    expect(policy.roles.adminMemberOnly).toBe(false);
  });
});
