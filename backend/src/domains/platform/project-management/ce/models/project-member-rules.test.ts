import { getAdminMemberOnlyProductLabel, ProjectMembershipRole, ProjectType } from "@app/db/schemas";

import { ProjectMemberRules } from "./project-member-rules";

describe("getAdminMemberOnlyProductLabel", () => {
  // The set is the whole contract: a product missing from it silently accepts a role that its permission resolver
  // then upgrades to the member rule set.
  test.each([
    [ProjectType.CertificateManager, "Certificate Manager"],
    [ProjectType.PAM, "Privileged Access Manager"],
    [ProjectType.AgentVault, "Agent Vault"]
  ])("should cover %s", (type, label) => {
    expect(getAdminMemberOnlyProductLabel(type)).toBe(label);
  });

  test.each([[ProjectType.SecretManager], [ProjectType.KMS], [ProjectType.SecretScanning]])(
    "should leave %s alone",
    (type) => {
      expect(getAdminMemberOnlyProductLabel(type)).toBeUndefined();
    }
  );
});

describe("ProjectMemberRules.assertProductAllowsRoles", () => {
  test.each([[ProjectType.AgentVault], [ProjectType.PAM], [ProjectType.CertificateManager]])(
    "should refuse a viewer role or a custom slug on %s",
    (type) => {
      expect(() => ProjectMemberRules.assertProductAllowsRoles(type, [{ role: ProjectMembershipRole.Viewer }])).toThrow(
        "only supports Admin and Member roles."
      );
      expect(() => ProjectMemberRules.assertProductAllowsRoles(type, [{ role: "some-custom-role" }])).toThrow(
        "only supports Admin and Member roles."
      );
    }
  );

  test.each([[ProjectMembershipRole.Admin], [ProjectMembershipRole.Member]])("should allow %s alone", (role) => {
    expect(() => ProjectMemberRules.assertProductAllowsRoles(ProjectType.AgentVault, [{ role }])).not.toThrow();
  });

  test("should not apply to Secrets Management", () => {
    expect(() =>
      ProjectMemberRules.assertProductAllowsRoles(ProjectType.SecretManager, [
        { role: ProjectMembershipRole.Viewer },
        { role: "some-custom-role" }
      ])
    ).not.toThrow();
  });
});

describe("ProjectMemberRules.retainAdminIn", () => {
  test("should keep an admin only in the admin-or-member products, naming an Agent Vault project rather than the product", () => {
    expect(ProjectMemberRules.retainAdminIn({ id: "p", type: ProjectType.SecretManager })).toBeUndefined();
    expect(ProjectMemberRules.retainAdminIn({ id: "p", type: ProjectType.PAM })?.refusal).toBe(
      "Privileged Access Manager must keep at least one admin"
    );
    expect(ProjectMemberRules.retainAdminIn({ id: "p", type: ProjectType.AgentVault })?.refusal).toBe(
      "This project must keep at least one admin"
    );
  });
});
