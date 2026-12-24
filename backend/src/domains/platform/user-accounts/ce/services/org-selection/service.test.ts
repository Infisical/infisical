import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { AuthenticationRefusedError, EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { FOREIGN_SSO_SESSION_ERROR_NAME } from "@app/domains/platform/organizations/ce/module";
import { AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { arrangeSignIn, claimsOf, orgSelection } from "../../testing/arrange-sign-in";
import { AuditedSignInRefusal } from "../helpers/sign-in-audit";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

describe("OrgSelectionService.selectOrganization", () => {
  test("should refuse a request without a user agent", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const org = accounts.addOrg();

    // Action
    const result = accounts.orgSelectionService.selectOrganization(
      orgSelection(user.id, org.id, { userAgent: undefined })
    );

    // Assert
    await expect(result).rejects.toThrow(
      new AuthenticationRefusedError({
        name: "User-Agent header is required",
        message: "You are not allowed to access this resource"
      })
    );
  });

  test("should refuse a non-member, an inactive member and a missing org", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const org = accounts.addOrg();
    const inactiveOrg = accounts.addOrg();
    await accounts.addMember(inactiveOrg.id, user.id, { isActive: false });

    // Action
    const nonMember = await accounts.orgSelectionService
      .selectOrganization(orgSelection(user.id, org.id))
      .catch((error: unknown) => error);
    const inactive = await accounts.orgSelectionService
      .selectOrganization(orgSelection(user.id, inactiveOrg.id))
      .catch((error: unknown) => error);

    // Assert
    expect(nonMember).toEqual(
      new PermissionDeniedError({ message: `User does not have access to the organization with ID ${org.id}` })
    );
    expect(inactive).toEqual(new PermissionDeniedError({ message: "User organization membership is inactive" }));
  });

  test("should answer an org that no longer exists as not found", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const orgId = "33333333-3333-3333-3333-333333333333";
    await accounts.accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: user.id }
    });

    // Action
    const result = accounts.orgSelectionService.selectOrganization(orgSelection(user.id, orgId));

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("should issue an org session, accept the invitation, record the sign-in and audit the selection", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const org = accounts.addOrg({ name: "Acme" });
    await accounts.addMember(org.id, user.id, { status: OrgMembershipStatus.Invited });

    // Action
    const result = await accounts.orgSelectionService.selectOrganization(orgSelection(user.id, org.id));

    // Assert
    if (result.isMfaEnabled) throw new Error("expected a session");
    expect(claimsOf(result.access)).toMatchObject({ organizationId: org.id, userId: user.id });
    expect(claimsOf(result.access).subOrganizationId).toBeUndefined();
    expect(accounts.orgMembership(org.id, user.id)).toMatchObject({
      status: OrgMembershipStatus.Accepted,
      lastLoginAuthMethod: AuthMethod.EMAIL
    });
    expect(result.audits).toHaveLength(1);
    expect(result.audits[0]).toMatchObject({
      orgId: org.id,
      principal: { id: user.id },
      actor: { metadata: { userId: user.id, authMethod: AuthMethod.EMAIL } },
      event: {
        type: EventType.SELECT_ORGANIZATION,
        metadata: { organizationId: org.id, organizationName: "Acme", mfaSatisfiedBy: "not-required" }
      },
      ipAddress: "10.0.0.1",
      userAgent: "Mozilla/5.0"
    });
  });

  test("should scope a sub-org session to its root and audit the sub-org selection", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const root = accounts.addOrg();
    const subOrg = accounts.addOrg({ rootOrgId: root.id, parentOrgId: root.id, name: "Team" });
    await accounts.addMember(root.id, user.id);
    await accounts.addMember(subOrg.id, user.id);

    // Action
    const result = await accounts.orgSelectionService.selectOrganization(orgSelection(user.id, subOrg.id));

    // Assert
    if (result.isMfaEnabled) throw new Error("expected a session");
    expect(claimsOf(result.access)).toMatchObject({ organizationId: root.id, subOrganizationId: subOrg.id });
    expect(result.audits[0].event).toEqual({
      type: EventType.SELECT_SUB_ORGANIZATION,
      metadata: {
        organizationId: subOrg.id,
        organizationName: "Team",
        rootOrganizationId: root.id,
        mfaSatisfiedBy: "not-required"
      }
    });
  });

  test("should refuse a sub-org whose root membership is missing", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const root = accounts.addOrg();
    const subOrg = accounts.addOrg({ rootOrgId: root.id, parentOrgId: root.id });
    await accounts.addMember(subOrg.id, user.id);

    // Action
    const result = accounts.orgSelectionService.selectOrganization(orgSelection(user.id, subOrg.id));

    // Assert
    await expect(result).rejects.toThrow("User does not have access to the root organization");
  });

  test("should hand out an MFA challenge and mail the code when the org enforces MFA", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add({ email: "ada@example.com" });
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id);
    accounts.organizationStore.mfaSettings.set(org.id, {
      enforceMfa: true,
      allowedMfaMethods: [MfaMethod.EMAIL],
      ssoMfaTrust: "none"
    });

    // Action
    const result = await accounts.orgSelectionService.selectOrganization(orgSelection(user.id, org.id));

    // Assert
    if (!result.isMfaEnabled) throw new Error("expected an MFA challenge");
    expect(result.mfaMethod).toBe(MfaMethod.EMAIL);
    expect(claimsOf(result.mfa)).toMatchObject({
      authTokenType: AuthTokenType.MFA_TOKEN,
      userId: user.id,
      organizationId: org.id,
      allowedMfaMethods: [MfaMethod.EMAIL]
    });
    expect(accounts.mailer.sent).toEqual([
      expect.objectContaining({ template: SmtpTemplates.EmailMfa, recipients: ["ada@example.com"] })
    ]);
    expect(result.audits).toEqual([]);
  });

  test("should refuse a session another org's IdP issued and hand the refusal's audit to the caller", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const org = accounts.addOrg({ name: "Acme", ssoPolicy: { authEnforced: true } });
    await accounts.addMember(org.id, user.id);

    // Action
    const error = await accounts.orgSelectionService
      .selectOrganization(
        orgSelection(user.id, org.id, { userAuthMethod: AuthMethod.OIDC, issuingRootOrgId: "another-root-org" })
      )
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(AuditedSignInRefusal);
    expect((error as AuditedSignInRefusal).name).toBe(FOREIGN_SSO_SESSION_ERROR_NAME);
    expect((error as AuditedSignInRefusal).audits).toEqual([
      expect.objectContaining({
        orgId: org.id,
        event: {
          type: EventType.SELECT_ORGANIZATION_REFUSED,
          metadata: { organizationId: org.id, organizationName: "Acme" }
        }
      })
    ]);
  });

  test("should audit an admin's SSO bypass before the selection and alert the other admins", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const admin = accounts.userStore.add({ email: "admin@example.com" });
    const otherAdmin = accounts.userStore.add({ email: "other@example.com" });
    const org = accounts.addOrg({ ssoPolicy: { authEnforced: true, bypassOrgAuthEnabled: true } });
    await accounts.addMember(org.id, admin.id, { role: OrgMembershipRole.Admin });
    await accounts.addMember(org.id, otherAdmin.id, { role: OrgMembershipRole.Admin });

    // Action
    const result = await accounts.orgSelectionService.selectOrganization(orgSelection(admin.id, org.id));

    // Assert
    expect(result.audits.map((audit) => audit.event.type)).toEqual([
      EventType.ORG_ADMIN_BYPASS_SSO,
      EventType.SELECT_ORGANIZATION
    ]);
    expect(accounts.mailer.sent.filter((mail) => mail.template === SmtpTemplates.OrgAdminBreakglassAccess)).toEqual([
      expect.objectContaining({
        recipients: ["other@example.com"]
      })
    ]);
  });

  test("should refuse a non-Google session while Google SSO is enforced, without an audit", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const org = accounts.addOrg({ ssoPolicy: { googleSsoAuthEnforced: true } });
    await accounts.addMember(org.id, user.id);

    // Action
    const error = await accounts.orgSelectionService
      .selectOrganization(orgSelection(user.id, org.id))
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(AuditedSignInRefusal);
    expect((error as AuditedSignInRefusal).hasDefaultName).toBe(true);
    expect((error as AuditedSignInRefusal).message).toContain("Login with Google SSO to access this resource.");
    expect((error as AuditedSignInRefusal).audits).toEqual([]);
  });

  test("should let an admin bypass enforced Google SSO when the org allows it", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const admin = accounts.userStore.add();
    const org = accounts.addOrg({ ssoPolicy: { googleSsoAuthEnforced: true, bypassOrgAuthEnabled: true } });
    await accounts.addMember(org.id, admin.id, { role: OrgMembershipRole.Admin });

    // Action
    const result = await accounts.orgSelectionService.selectOrganization(orgSelection(admin.id, org.id));

    // Assert
    expect(result.isMfaEnabled).toBe(false);
    expect(result.audits.map((audit) => audit.event.type)).toEqual([
      EventType.ORG_ADMIN_BYPASS_SSO,
      EventType.SELECT_ORGANIZATION
    ]);
  });

  test("should stamp the root org when a Google session selects it", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id);

    // Action
    await accounts.orgSelectionService.selectOrganization(
      orgSelection(user.id, org.id, { userAuthMethod: AuthMethod.GOOGLE })
    );

    // Assert
    expect(accounts.googleSsoLogins.rootOrgIds).toEqual([org.id]);
  });

  test("should tell a new device by mail and in the app, once", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add({ email: "ada@example.com" });
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id);

    // Action
    await accounts.orgSelectionService.selectOrganization(orgSelection(user.id, org.id));
    await accounts.orgSelectionService.selectOrganization(orgSelection(user.id, org.id));

    // Assert
    expect(accounts.userStore.row(user.id)?.devices).toEqual([{ ip: "10.0.0.1", userAgent: "Mozilla/5.0" }]);
    expect(accounts.mailer.sent.filter((mail) => mail.template === SmtpTemplates.NewDeviceJoin)).toHaveLength(1);
  });
});
