import { ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { genericProjectRoles } from "@app/domains/platform/projects/ce/module";

import { ProjectProductPolicy } from "./project-product-policies";

const policyOf = (type: ProjectType) => ProjectProductPolicy.byType[type];
const refusal = (message: string) => new RuleViolationError({ message });

describe("ProjectProductPolicy", () => {
  // Contract: a product missing here accepts a role its permission resolver then upgrades to member rules.
  test.each([
    [ProjectType.CertificateManager, true],
    [ProjectType.PAM, true],
    [ProjectType.AgentVault, true],
    [ProjectType.SecretManager, false],
    [ProjectType.KMS, false],
    [ProjectType.SecretScanning, false]
  ])("should make %s admin/member only: %s", (type, adminOrMemberOnly) => {
    expect(policyOf(type).isAdminOrMemberOnly).toBe(adminOrMemberOnly);
  });

  test("should refuse creating, updating and deleting a PAM project with the messages callers have always seen", () => {
    const pam = policyOf(ProjectType.PAM);

    expect(() => pam.assertCanCreate({ usesTemplate: false })).toThrow(
      refusal(
        "Privileged Access Manager projects cannot be created directly. One is created for your organization automatically."
      )
    );
    expect(() => pam.assertCanUpdate()).toThrow(
      refusal("Privileged Access Manager is managed for your organization and cannot be renamed or reconfigured here.")
    );
    expect(() => pam.assertCanDelete()).toThrow(refusal("Privileged Access Manager projects cannot be deleted."));
  });

  test("should refuse templates on Agent Vault and give it no default environments", () => {
    const agentVault = policyOf(ProjectType.AgentVault);

    expect(() => agentVault.assertCanCreate({ usesTemplate: true })).toThrow(
      refusal("Agent Vault projects don't use project templates")
    );
    expect(() => agentVault.assertCanCreate({ usesTemplate: false })).not.toThrow();
    expect(agentVault.createsDefaultEnvironments).toBe(false);
  });

  test("should limit Secret Scanning to one project per org on create", () => {
    const secretScanning = policyOf(ProjectType.SecretScanning);

    expect(secretScanning.isLimitedToOnePerOrg).toBe(true);
    expect(() => secretScanning.assertFirstInOrg({ orgHasProject: true })).toThrow(
      refusal("Secret Scanning is limited to one project per organization at this time.")
    );
    expect(() => secretScanning.assertFirstInOrg({ orgHasProject: false })).not.toThrow();
  });

  test("should let only admins change Certificate Manager settings", () => {
    const certManager = policyOf(ProjectType.CertificateManager);

    expect(() => certManager.assertUpdatableBy({ isAdmin: false })).toThrow(
      new PermissionDeniedError({ message: "Only admins can update Certificate Manager project settings" })
    );
    expect(() => certManager.assertUpdatableBy({ isAdmin: true })).not.toThrow();
    expect(() => policyOf(ProjectType.SecretManager).assertUpdatableBy({ isAdmin: false })).not.toThrow();
  });

  test("should let only Secrets Management projects set a default membership role", () => {
    const withDefaultRole = Object.values(ProjectType).filter((type) => {
      try {
        policyOf(type).assertHasDefaultMembershipRole();
        return true;
      } catch {
        return false;
      }
    });

    expect(withDefaultRole).toEqual([ProjectType.SecretManager]);
    expect(() => policyOf(ProjectType.KMS).assertHasDefaultMembershipRole()).toThrow(
      refusal("A default role can only be set on Secrets Management projects.")
    );
  });

  test("should give only Secrets Management a grace period, the plan's project limit and paid temporary access", () => {
    const flags = Object.entries(ProjectProductPolicy.byType).filter(
      ([, policy]) => policy.hasDeletionGracePeriod || policy.countsTowardPlanLimit || policy.temporaryAccessNeedsPlan
    );

    expect(flags.map(([type]) => type)).toEqual([ProjectType.SecretManager]);
    expect(policyOf(ProjectType.SecretManager)).toMatchObject({
      hasDeletionGracePeriod: true,
      countsTowardPlanLimit: true,
      temporaryAccessNeedsPlan: true
    });
  });

  test("should name the project, not the product, when an Agent Vault project must keep an admin", () => {
    expect(policyOf(ProjectType.AgentVault).retainAdminIn("p1")).toEqual({
      role: ProjectMembershipRole.Admin,
      scope: { scope: "project", projectId: "p1" },
      holders: { usersOnly: false, countsUnexpiredTemporary: true },
      enforced: "when-losing-a-holder",
      refusal: "This project must keep at least one admin"
    });
    expect(policyOf(ProjectType.PAM).retainAdminIn("p1")?.refusal).toBe(
      "Privileged Access Manager must keep at least one admin"
    );
    expect(policyOf(ProjectType.SecretManager).retainAdminIn("p1")).toBeUndefined();
  });

  test("should accept only one admin or member role where the product has no others", () => {
    const pam = policyOf(ProjectType.PAM);

    expect(() => pam.assertAllowsRoles([{ role: ProjectMembershipRole.Viewer }])).toThrow(
      refusal("Privileged Access Manager only supports Admin and Member roles.")
    );
    expect(() =>
      pam.assertAllowsRoles([{ role: ProjectMembershipRole.Admin }, { role: ProjectMembershipRole.Member }])
    ).toThrow(refusal("Privileged Access Manager memberships hold a single role."));
    expect(() => pam.assertAllowsRoles([{ role: ProjectMembershipRole.Member }])).not.toThrow();
    expect(() =>
      policyOf(ProjectType.SecretManager).assertAllowsRoles([
        { role: ProjectMembershipRole.Viewer },
        { role: ProjectMembershipRole.NoAccess }
      ])
    ).not.toThrow();
  });

  test("should check only the slugs, not how many, for callers that never limited the count", () => {
    const pam = policyOf(ProjectType.PAM);

    expect(() =>
      pam.assertAllowsRoleSlugs([{ role: ProjectMembershipRole.Admin }, { role: ProjectMembershipRole.Member }])
    ).not.toThrow();
    expect(() => pam.assertAllowsRoleSlugs([{ role: ProjectMembershipRole.NoAccess }])).toThrow(
      refusal("Privileged Access Manager only supports Admin and Member roles.")
    );
  });

  test("should apply no product rule to a type outside the enum", () => {
    const policy = ProjectProductPolicy.forType("legacy-type");

    expect(() => policy.assertCanCreate({ usesTemplate: true })).not.toThrow();
    expect(() => policy.assertFirstInOrg({ orgHasProject: true })).not.toThrow();
    expect(() => policy.assertCanUpdate()).not.toThrow();
    expect(() => policy.assertUpdatableBy({ isAdmin: false })).not.toThrow();
    expect(() => policy.assertCanDelete()).not.toThrow();
    expect(policy.isAdminOrMemberOnly).toBe(false);
    expect(policy.createsDefaultEnvironments).toBe(true);
  });
});

describe("ProjectProductPolicy.builtInRoles", () => {
  const listed = (type: string) =>
    ProjectProductPolicy.forType(type)
      .builtInRoles("p1")
      .map(({ slug, name, description }) => ({ slug, name, description }));

  test("should list admin, member, viewer and no access, in that order, for an ordinary project", () => {
    const roles = ProjectProductPolicy.forType(ProjectType.SecretManager).builtInRoles("p1");

    expect(roles.map(({ slug, name, description }) => ({ slug, name, description }))).toEqual([
      { slug: "admin", name: "Admin", description: "Full administrative access over a project" },
      { slug: "member", name: "Member", description: "Limited read/write role in a project" },
      { slug: "viewer", name: "Viewer", description: "Only read role in a project" },
      { slug: "no-access", name: "No Access", description: "No access to any resources in the project" }
    ]);
    roles.forEach((role) => {
      expect(role.projectId).toBe("p1");
      expect(role.permissions).toBe((genericProjectRoles as Record<string, unknown>)[role.slug]);
    });
    expect(listed(ProjectType.CertificateManager)).toEqual(listed(ProjectType.SecretManager));
    expect(listed(ProjectType.PAM)).toEqual(listed(ProjectType.SecretManager));
    expect(listed("legacy-type")).toEqual(listed(ProjectType.SecretManager));
  });

  test("should offer the cryptographic operator only in KMS projects, after member", () => {
    expect(listed(ProjectType.KMS).map(({ slug }) => slug)).toEqual([
      "admin",
      "member",
      ProjectMembershipRole.KmsCryptographicOperator,
      "viewer",
      "no-access"
    ]);
    const elsewhere = Object.values(ProjectType)
      .filter((type) => type !== ProjectType.KMS)
      .flatMap((type) => listed(type).map(({ slug }) => slug));
    expect(elsewhere).not.toContain(ProjectMembershipRole.KmsCryptographicOperator);
  });

  test("should list only admin and member in Agent Vault, with its own descriptions", () => {
    expect(listed(ProjectType.AgentVault)).toEqual([
      { slug: "admin", name: "Admin", description: "Full administrative access over this project" },
      { slug: "member", name: "Member", description: "Create sessions over the access bundles they're granted" }
    ]);
  });

  test("should describe Secret Scanning's roles in its own words", () => {
    expect(listed(ProjectType.SecretScanning).map(({ description }) => description)).toEqual([
      "Full administrative access over secret scanning",
      "Limited read/write role in secret scanning",
      "Only read role in secret scanning",
      "No access to any resources in secret scanning"
    ]);
  });
});

describe("ProjectProductPolicy templates and project caps", () => {
  const supportsTemplates = (type: ProjectType) => () => ProjectProductPolicy.forType(type).assertSupportsTemplates();

  test("should refuse templates of Certificate Manager and Agent Vault projects only", () => {
    expect(supportsTemplates(ProjectType.CertificateManager)).toThrow(
      new RuleViolationError({ message: "Certificate Manager project templates are not supported" })
    );
    expect(supportsTemplates(ProjectType.AgentVault)).toThrow(
      new RuleViolationError({ message: "Agent Vault project templates are not supported" })
    );
    [ProjectType.SecretManager, ProjectType.KMS, ProjectType.SecretScanning, ProjectType.PAM].forEach((type) =>
      expect(supportsTemplates(type)).not.toThrow()
    );
  });

  test("should let only Secrets Management templates carry environments", () => {
    const withEnvironments = Object.values(ProjectType).filter(
      (type) => ProjectProductPolicy.forType(type).templatesCarryEnvironments
    );
    expect(withEnvironments).toEqual([ProjectType.SecretManager]);
    expect(() =>
      ProjectProductPolicy.forType(ProjectType.KMS).assertTemplateEnvironments({ environments: [{}], action: "create" })
    ).toThrow("Cannot configure environments for non-SecretManager project templates");
  });

  test("should refuse removing a Secrets Management template's environments, but not leaving them unchanged", () => {
    const policy = ProjectProductPolicy.forType(ProjectType.SecretManager);
    expect(() => policy.assertTemplateEnvironments({ environments: null, action: "update" })).toThrow(
      "Environments cannot be removed for SecretManager project templates"
    );
    expect(() => policy.assertTemplateEnvironments({ environments: undefined, action: "update" })).not.toThrow();
    expect(() => policy.assertTemplateEnvironments({ environments: null, action: "create" })).not.toThrow();
  });

  test("should cap only Secrets Management projects per org", () => {
    const capped = Object.values(ProjectType).filter(
      (type) => ProjectProductPolicy.forType(type).countsTowardProjectsPerOrgCap
    );
    expect(capped).toEqual([ProjectType.SecretManager]);
  });
});
