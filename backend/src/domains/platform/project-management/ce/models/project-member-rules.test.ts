import { ProjectMembershipRole, ProjectType } from "@app/db/schemas";

import { ProjectMemberRules } from "./project-member-rules";
import { ProjectProductPolicy } from "./project-product-policies";

describe("ProjectProductPolicy.assertAllowsRoles", () => {
  test.each([[ProjectType.AgentVault], [ProjectType.PAM], [ProjectType.CertificateManager]])(
    "should refuse a viewer role or a custom slug on %s",
    (type) => {
      expect(() =>
        ProjectProductPolicy.forType(type).assertAllowsRoles([{ role: ProjectMembershipRole.Viewer }])
      ).toThrow("only supports Admin and Member roles.");
      expect(() => ProjectProductPolicy.forType(type).assertAllowsRoles([{ role: "some-custom-role" }])).toThrow(
        "only supports Admin and Member roles."
      );
    }
  );

  test.each([[ProjectMembershipRole.Admin], [ProjectMembershipRole.Member]])("should allow %s alone", (role) => {
    expect(() => ProjectProductPolicy.forType(ProjectType.AgentVault).assertAllowsRoles([{ role }])).not.toThrow();
  });

  test("should not apply to Secrets Management", () => {
    expect(() =>
      ProjectProductPolicy.forType(ProjectType.SecretManager).assertAllowsRoles([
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
