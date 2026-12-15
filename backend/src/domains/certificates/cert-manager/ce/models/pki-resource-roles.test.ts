import { ResourceMembershipRole, ResourceType } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { Grant } from "@app/domains/platform/access-control/ce/module";

import {
  PKI_RESOURCE_PERMISSION_SUB,
  PkiResourcePermissionActions,
  PkiResourceRoles
} from "./pki-resource-roles";

describe("PkiResourceRoles", () => {
  test("defines implicit member Read and Product Admin Read+ManageAccess fallback", () => {
    const roles = new PkiResourceRoles(ResourceType.CertificateAuthority);
    expect(roles.projectMemberRules()).toEqual([
      {
        action: PkiResourcePermissionActions.Read,
        subject: PKI_RESOURCE_PERMISSION_SUB[ResourceType.CertificateAuthority]
      }
    ]);
    expect(roles.projectAdminRules()).toEqual([
      {
        action: [PkiResourcePermissionActions.Read, PkiResourcePermissionActions.ManageAccess],
        subject: PKI_RESOURCE_PERMISSION_SUB[ResourceType.CertificateAuthority]
      }
    ]);
  });

  test("grants CA-specific Revoke and ManageDeleteProtection only on Admin for CertificateAuthority", () => {
    const caRoles = new PkiResourceRoles(ResourceType.CertificateAuthority);
    const adminGrant = Grant.restore({ slug: ResourceMembershipRole.Admin });
    const operatorGrant = Grant.restore({ slug: ResourceMembershipRole.Operator });

    expect(caRoles.rulesFor(operatorGrant)).toEqual([
      {
        action: [PkiResourcePermissionActions.Read, PkiResourcePermissionActions.Edit],
        subject: PKI_RESOURCE_PERMISSION_SUB[ResourceType.CertificateAuthority]
      }
    ]);
    expect(caRoles.rulesFor(adminGrant)[0]?.action).toEqual(
      expect.arrayContaining([
        PkiResourcePermissionActions.Delete,
        PkiResourcePermissionActions.ManageAccess,
        PkiResourcePermissionActions.Revoke,
        PkiResourcePermissionActions.ManageDeleteProtection
      ])
    );

    const policyRoles = new PkiResourceRoles(ResourceType.CertificatePolicy);
    expect(policyRoles.rulesFor(adminGrant)[0]?.action).not.toContain(PkiResourcePermissionActions.Revoke);
  });

  test("rejects custom roles and unknown built-in roles", () => {
    const roles = new PkiResourceRoles(ResourceType.CertificateProfile);
    const customGrant = Grant.custom([]);
    expect(() => roles.rulesFor(customGrant)).toThrow(RuleViolationError);

    const unknownGrant = Grant.restore({ slug: "auditor" });
    expect(() => roles.rulesFor(unknownGrant)).toThrow(EntityNotFoundError);
  });
});
