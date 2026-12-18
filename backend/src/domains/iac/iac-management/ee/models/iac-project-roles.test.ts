import { ProjectMembershipRole } from "@app/db/schemas";
import { ProjectPermissionV2Schema } from "@app/domains/platform/projects/ce/module";

import { iacBuiltInRoles } from "./iac-project-roles";

// The roles tab duplicates a built-in role by re-submitting its rules, so each one has to pass the role API schema.
describe("IaC built-in project roles", () => {
  const roles = Object.entries(iacBuiltInRoles).filter(([slug]) => slug !== ProjectMembershipRole.NoAccess);

  test.each(roles)("every rule of the %s role is accepted by the role API", (_slug, rules) => {
    expect(rules).not.toHaveLength(0);
    rules.forEach((rule) => {
      const result = ProjectPermissionV2Schema.safeParse(rule);
      expect(result.success ? null : { rule, issues: result.error.issues }).toBeNull();
    });
  });
});
