import { randomUUID } from "node:crypto";

import { RESOURCE_SCOPE, ResourceType } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { Grant, Permission } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import {
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub,
  ProjectResourcePermission
} from "@app/domains/platform/projects/ce/module";
import { OauthScope } from "@app/lib/auth/oauth-scopes";

import { ApplicationRoles } from "./application-resource-roles";
import {
  applicationAdminPermissions,
  applicationAuditorPermissions,
  ApplicationCertificatePermissionActions,
  ApplicationEnrollmentPermissionActions,
  applicationOperatorPermissions,
  ApplicationPermissionActions,
  ApplicationPermissionSub,
  ApplicationPkiSyncPermissionActions,
  projectAdminApplicationFallbackPermissions
} from "./permissions/application-roles";

describe("ApplicationRoles.rulesFor", () => {
  test.each([
    ["admin", applicationAdminPermissions],
    ["operator", applicationOperatorPermissions],
    ["auditor", applicationAuditorPermissions]
  ])("should resolve the application role %s to its rules", (slug, expected) => {
    // Setup
    const roles = new ApplicationRoles();

    // Action
    const rules = roles.rulesFor(Grant.restore({ slug }));

    // Assert
    expect(rules).toBe(expected);
    expect(roles.resourceType).toBe(ResourceType.CertificateApplication);
  });

  test("should let an operator, and not an auditor, request a certificate revocation", () => {
    // Setup
    const check = {
      action: ApplicationCertificatePermissionActions.RequestRevocation,
      subject: ApplicationPermissionSub.Certificates
    };

    // Action
    const granted = ["operator", "auditor"].map((slug) =>
      Permission.fromRules({ rules: new ApplicationRoles().rulesFor(Grant.restore({ slug })) }).can(check)
    );

    // Assert
    expect(granted).toEqual([true, false]);
  });

  test("should refuse a custom application role", () => {
    // Setup
    const roles = new ApplicationRoles();

    // Action
    const resolve = () => roles.rulesFor(Grant.restore({ slug: "custom", packedRules: [] }));

    // Assert
    expect(resolve).toThrow(RuleViolationError);
    expect(resolve).toThrow("Custom resource-level roles are not supported yet");
  });

  test.each(["ghost", "constructor"])("should refuse the unknown application role %s", (slug) => {
    // Setup
    const roles = new ApplicationRoles();

    // Action
    const resolve = () => roles.rulesFor(Grant.restore({ slug }));

    // Assert
    expect(resolve).toThrow(EntityNotFoundError);
    expect(resolve).toThrow(`Application role '${slug}' not found`);
    expect(resolve).toThrow(expect.objectContaining({ name: "ApplicationRoleInvalid" }) as Error);
  });
});

describe("ApplicationRoles.projectAdminRules", () => {
  test("should give a project admin the application fallback rules", () => {
    // Setup
    const roles = new ApplicationRoles();

    // Action
    const rules = roles.projectAdminRules();

    // Assert
    expect(rules).toBe(projectAdminApplicationFallbackPermissions);
  });
});

describe("ApplicationRoles OAuth scope rules", () => {
  const certificates = ApplicationPermissionSub.Certificates;
  const permissionFor = async (scope: OauthScope) => {
    const { grantStore, seed } = buildAccessControl();
    const resource = {
      scope: RESOURCE_SCOPE,
      orgId: randomUUID(),
      projectId: randomUUID(),
      resourceType: ResourceType.CertificateApplication,
      resourceId: randomUUID()
    } as const;
    const userId = randomUUID();
    await seed.membership({ ...resource, actor: { userId }, roles: [{ role: "admin" }] });
    const grants = await grantStore.findActorGrants(Actor.user(userId), resource);
    return ProjectResourcePermission.fromGrants({
      grants,
      roles: new ApplicationRoles(),
      isProjectAdmin: false,
      oauthScopes: [scope]
    });
  };

  test("should let a certificate-manager:read token read an application's certificates but not their keys or changes", async () => {
    // Action
    const permission = await permissionFor(OauthScope.CertificateManagerRead);

    // Assert
    expect(permission.can({ action: ApplicationCertificatePermissionActions.Read, subject: certificates })).toBe(true);
    expect(
      permission.can({ action: ApplicationCertificatePermissionActions.ReadPrivateKey, subject: certificates })
    ).toBe(false);
    expect(permission.can({ action: ApplicationCertificatePermissionActions.Create, subject: certificates })).toBe(
      false
    );
    expect(permission.can({ action: ApplicationCertificatePermissionActions.Delete, subject: certificates })).toBe(
      false
    );
    expect(
      permission.can({ action: ApplicationPkiSyncPermissionActions.Create, subject: ApplicationPermissionSub.PkiSyncs })
    ).toBe(false);
    expect(
      permission.can({ action: ApplicationPermissionActions.Edit, subject: ApplicationPermissionSub.Application })
    ).toBe(false);
    expect(
      permission.can({ action: ApplicationPermissionActions.Delete, subject: ApplicationPermissionSub.Application })
    ).toBe(false);
    expect(
      permission.can({
        action: ApplicationEnrollmentPermissionActions.Edit,
        subject: ApplicationPermissionSub.ApplicationEnrollment
      })
    ).toBe(false);
  });

  test("should let a certificate-manager:write token read private keys, issue, revoke, delete and create syncs", async () => {
    // Action
    const permission = await permissionFor(OauthScope.CertificateManagerWrite);

    // Assert
    expect(permission.can({ action: ApplicationCertificatePermissionActions.Create, subject: certificates })).toBe(
      true
    );
    expect(permission.can({ action: ApplicationCertificatePermissionActions.Delete, subject: certificates })).toBe(
      true
    );
    expect(
      permission.can({
        action: ProjectPermissionCertificateProfileActions.IssueCert,
        subject: ProjectPermissionSub.CertificateProfiles
      })
    ).toBe(true);
    expect(
      permission.can({ action: ApplicationPkiSyncPermissionActions.Create, subject: ApplicationPermissionSub.PkiSyncs })
    ).toBe(true);
    expect(
      permission.can({ action: ApplicationCertificatePermissionActions.ReadPrivateKey, subject: certificates })
    ).toBe(true);
    expect(
      permission.can({ action: ApplicationPermissionActions.Edit, subject: ApplicationPermissionSub.Application })
    ).toBe(true);
    expect(
      permission.can({ action: ApplicationPermissionActions.Delete, subject: ApplicationPermissionSub.Application })
    ).toBe(true);
    expect(
      permission.can({
        action: ApplicationEnrollmentPermissionActions.Edit,
        subject: ApplicationPermissionSub.ApplicationEnrollment
      })
    ).toBe(true);
  });
});
