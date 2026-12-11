import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { LoginMethod } from "@app/domains/platform/instance-config-core/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FOREIGN_SSO_SESSION_ERROR_NAME } from "@app/domains/platform/organizations/ce/module";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { ProviderAuthResult } from "@app/services/auth/auth-type";

import { TokenType } from "../../models/one-time-token";
import { buildUserAccounts, TEST_AUTH_SECRET } from "../../testing/build-user-accounts";
import { AuditedSignInRefusal } from "./service";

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

type TClaims = Record<string, unknown>;
const claimsOf = (token: string) => crypto.jwt().verify(token, TEST_AUTH_SECRET) as TClaims;

const arrange = ({ enabledLoginMethods = null }: { enabledLoginMethods?: LoginMethod[] | null } = {}) => {
  const accessControl = buildAccessControl();
  const organizations = buildOrganizations(accessControl);
  const { organizationStore, orgPermissionService, actorContextService, ssoSessionService } = organizations;
  const organizationsService = organizations.organizationsService!;
  const instanceConfigService = new FakeInstanceConfigService({ settings: { enabledLoginMethods } });
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    actorContextService,
    ssoSessionService,
    organizationsService,
    instanceConfigService
  });

  const addOrg = (overrides: Parameters<typeof actorOrg>[0] = {}) => {
    const org = actorOrg(overrides);
    organizationStore.add(org);
    return org;
  };

  const addMember = async (
    orgId: string,
    userId: string,
    {
      role = OrgMembershipRole.Member,
      status = OrgMembershipStatus.Accepted,
      isActive = true
    }: { role?: string; status?: OrgMembershipStatus; isActive?: boolean } = {}
  ) => {
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role }],
      status,
      isActive
    });
  };

  const orgMembership = (orgId: string, userId: string) =>
    [...accessControl.grantStore.rows.memberships.values()].find(
      (row) => row.scopeOrgId === orgId && row.actorUserId === userId && row.scope === AccessScope.Organization
    );

  return { ...accounts, accessControl, organizationStore, addOrg, addMember, orgMembership };
};

const passwordUser = async (accounts: ReturnType<typeof arrange>, password = "correct horse") => {
  const user = accounts.userStore.add({ email: "ada@example.com", username: "ada@example.com" });
  accounts.userStore.setPassword(user.id, await crypto.hashing().createHash(password, 4));
  return user;
};

const selection = (userId: string, organizationId: string, overrides: Record<string, unknown> = {}) => ({
  userAgent: "Mozilla/5.0",
  ipAddress: "10.0.0.1",
  organizationId,
  userId,
  userAuthMethod: AuthMethod.EMAIL,
  ...overrides
});

describe("SignInService.loginGenServerPublicKey", () => {
  test("should answer with the account's salt and a server key, and save the handshake", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add(
      { username: "ada@example.com", email: "ada@example.com" },
      { salt: "salt", verifier: "00ff" }
    );

    // Action
    const result = await accounts.signInService.loginGenServerPublicKey({
      email: "ada@example.com",
      clientPublicKey: "client-key"
    });

    // Assert
    expect(result.salt).toBe("salt");
    expect(result.serverPublicKey).toEqual(expect.any(String));
    expect(accounts.userStore.keyMaterial(user.id)).toMatchObject({ clientPublicKey: "client-key" });
  });

  test("should pick the account whose username matches exactly when several differ only in case", async () => {
    // Setup
    const accounts = arrange();
    accounts.userStore.add({ username: "Ada@example.com" }, { salt: "upper", verifier: "00ff" });
    accounts.userStore.add({ username: "ada@example.com" }, { salt: "lower", verifier: "00ff" });

    // Action
    const result = await accounts.signInService.loginGenServerPublicKey({
      email: "ada@example.com",
      clientPublicKey: "client-key"
    });

    // Assert
    expect(result.salt).toBe("lower");
  });

  const withKeys = { salt: "salt", verifier: "00ff" };
  test.each([
    ["no account has the email", null, null],
    ["the account never accepted", { username: "ada@example.com", isAccepted: false }, withKeys],
    ["the account has no SRP verifier", { username: "ada@example.com" }, {}],
    [
      "the account cannot sign in with email",
      { username: "ada@example.com", authMethods: [AuthMethod.GOOGLE] },
      withKeys
    ]
  ])("should refuse with the same invalid credentials error when %s", async (_case, account, keyMaterial) => {
    // Setup
    const accounts = arrange();
    if (account && keyMaterial) accounts.userStore.add(account, keyMaterial);

    // Action
    const result = accounts.signInService.loginGenServerPublicKey({ email: "ada@example.com", clientPublicKey: "c" });

    // Assert
    await expect(result).rejects.toEqual(new RuleViolationError({ message: "Invalid credentials" }));
  });

  test("should refuse while email sign-in is disabled unless the user administers an org", async () => {
    // Setup
    const accounts = arrange({ enabledLoginMethods: [LoginMethod.GOOGLE] });
    const member = accounts.userStore.add({ username: "member@example.com" }, { salt: "salt", verifier: "00ff" });
    const admin = accounts.userStore.add({ username: "admin@example.com" }, { salt: "salt", verifier: "00ff" });
    const org = accounts.addOrg();
    await accounts.addMember(org.id, member.id);
    await accounts.addMember(org.id, admin.id, { role: OrgMembershipRole.Admin });

    // Action
    const refused = await accounts.signInService
      .loginGenServerPublicKey({ email: "member@example.com", clientPublicKey: "c" })
      .catch((error: unknown) => error);
    const allowed = await accounts.signInService.loginGenServerPublicKey({
      email: "admin@example.com",
      clientPublicKey: "c"
    });

    // Assert
    expect(refused).toEqual(new RuleViolationError({ message: "Login with email is disabled by administrator." }));
    expect(allowed.salt).toBe("salt");
  });
});

describe("SignInService.login", () => {
  test("should issue a session for the right password and reset the failed attempts", async () => {
    // Setup
    const accounts = arrange();
    const user = await passwordUser(accounts);
    await accounts.userStore.incrementFailedPasswordAttempts(user.id);

    // Action
    const { tokens, user: signedIn } = await accounts.signInService.login({
      email: " Ada@Example.com ",
      password: "correct horse",
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0"
    });

    // Assert
    expect(signedIn.id).toBe(user.id);
    expect(claimsOf(tokens.accessToken)).toMatchObject({
      authTokenType: AuthTokenType.ACCESS_TOKEN,
      userId: user.id,
      authMethod: AuthMethod.EMAIL
    });
    expect(claimsOf(tokens.refreshToken)).toMatchObject({ authTokenType: AuthTokenType.REFRESH_TOKEN });
    expect(accounts.userStore.row(user.id)?.consecutiveFailedPasswordAttempts).toBe(0);
  });

  test("should count a wrong password and refuse it as invalid credentials", async () => {
    // Setup
    const accounts = arrange();
    const user = await passwordUser(accounts);

    // Action
    const result = accounts.signInService.login({
      email: "ada@example.com",
      password: "wrong",
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0"
    });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Invalid credentials" }));
    expect(accounts.userStore.row(user.id)?.consecutiveFailedPasswordAttempts).toBe(1);
  });

  test("should refuse an unknown user and an account without a password alike", async () => {
    // Setup
    const accounts = arrange();
    accounts.userStore.add({ username: "social@example.com", authMethods: [AuthMethod.GOOGLE] });
    const signIn = (email: string) =>
      accounts.signInService.login({ email, password: "x", ip: "10.0.0.1", userAgent: "Mozilla/5.0" });

    // Action
    const unknown = await signIn("nobody@example.com").catch((error: unknown) => error);
    const social = await signIn("social@example.com").catch((error: unknown) => error);

    // Assert
    expect(unknown).toEqual(new RuleViolationError({ message: "Invalid credentials" }));
    expect(social).toEqual(new RuleViolationError({ message: "Invalid credentials" }));
  });

  test("should refuse while email sign-in is disabled for a user who administers no org", async () => {
    // Setup
    const accounts = arrange({ enabledLoginMethods: [LoginMethod.GOOGLE] });
    await passwordUser(accounts);

    // Action
    const result = accounts.signInService.login({
      email: "ada@example.com",
      password: "correct horse",
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0"
    });

    // Assert
    await expect(result).rejects.toThrow("Invalid credentials");
  });
});

describe("SignInService.selectOrganization", () => {
  test("should refuse a request without a user agent", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();
    const org = accounts.addOrg();

    // Action
    const result = accounts.signInService.selectOrganization(selection(user.id, org.id, { userAgent: undefined }));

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
    const accounts = arrange();
    const user = accounts.userStore.add();
    const org = accounts.addOrg();
    const inactiveOrg = accounts.addOrg();
    await accounts.addMember(inactiveOrg.id, user.id, { isActive: false });

    // Action
    const nonMember = await accounts.signInService
      .selectOrganization(selection(user.id, org.id))
      .catch((error: unknown) => error);
    const inactive = await accounts.signInService
      .selectOrganization(selection(user.id, inactiveOrg.id))
      .catch((error: unknown) => error);

    // Assert
    expect(nonMember).toEqual(
      new PermissionDeniedError({ message: `User does not have access to the organization with ID ${org.id}` })
    );
    expect(inactive).toEqual(new PermissionDeniedError({ message: "User organization membership is inactive" }));
  });

  test("should answer an org that no longer exists as not found", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();
    const orgId = "33333333-3333-3333-3333-333333333333";
    await accounts.accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: user.id }
    });

    // Action
    const result = accounts.signInService.selectOrganization(selection(user.id, orgId));

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("should issue an org session, accept the invitation, record the sign-in and audit the selection", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();
    const org = accounts.addOrg({ name: "Acme" });
    await accounts.addMember(org.id, user.id, { status: OrgMembershipStatus.Invited });

    // Action
    const result = await accounts.signInService.selectOrganization(selection(user.id, org.id));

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
    const accounts = arrange();
    const user = accounts.userStore.add();
    const root = accounts.addOrg();
    const subOrg = accounts.addOrg({ rootOrgId: root.id, parentOrgId: root.id, name: "Team" });
    await accounts.addMember(root.id, user.id);
    await accounts.addMember(subOrg.id, user.id);

    // Action
    const result = await accounts.signInService.selectOrganization(selection(user.id, subOrg.id));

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
    const accounts = arrange();
    const user = accounts.userStore.add();
    const root = accounts.addOrg();
    const subOrg = accounts.addOrg({ rootOrgId: root.id, parentOrgId: root.id });
    await accounts.addMember(subOrg.id, user.id);

    // Action
    const result = accounts.signInService.selectOrganization(selection(user.id, subOrg.id));

    // Assert
    await expect(result).rejects.toThrow("User does not have access to the root organization");
  });

  test("should hand out an MFA challenge and mail the code when the org enforces MFA", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ email: "ada@example.com" });
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id);
    accounts.organizationStore.mfaSettings.set(org.id, {
      enforceMfa: true,
      allowedMfaMethods: [MfaMethod.EMAIL],
      ssoMfaTrust: "none"
    });

    // Action
    const result = await accounts.signInService.selectOrganization(selection(user.id, org.id));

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
    const accounts = arrange();
    const user = accounts.userStore.add();
    const org = accounts.addOrg({ name: "Acme", ssoPolicy: { authEnforced: true } });
    await accounts.addMember(org.id, user.id);

    // Action
    const error = await accounts.signInService
      .selectOrganization(
        selection(user.id, org.id, { userAuthMethod: AuthMethod.OIDC, issuingRootOrgId: "another-root-org" })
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
    const accounts = arrange();
    const admin = accounts.userStore.add({ email: "admin@example.com" });
    const otherAdmin = accounts.userStore.add({ email: "other@example.com" });
    const org = accounts.addOrg({ ssoPolicy: { authEnforced: true, bypassOrgAuthEnabled: true } });
    await accounts.addMember(org.id, admin.id, { role: OrgMembershipRole.Admin });
    await accounts.addMember(org.id, otherAdmin.id, { role: OrgMembershipRole.Admin });

    // Action
    const result = await accounts.signInService.selectOrganization(selection(admin.id, org.id));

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
    const accounts = arrange();
    const user = accounts.userStore.add();
    const org = accounts.addOrg({ ssoPolicy: { googleSsoAuthEnforced: true } });
    await accounts.addMember(org.id, user.id);

    // Action
    const error = await accounts.signInService
      .selectOrganization(selection(user.id, org.id))
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(AuditedSignInRefusal);
    expect((error as AuditedSignInRefusal).hasDefaultName).toBe(true);
    expect((error as AuditedSignInRefusal).message).toContain("Login with Google SSO to access this resource.");
    expect((error as AuditedSignInRefusal).audits).toEqual([]);
  });

  test("should let an admin bypass enforced Google SSO when the org allows it", async () => {
    // Setup
    const accounts = arrange();
    const admin = accounts.userStore.add();
    const org = accounts.addOrg({ ssoPolicy: { googleSsoAuthEnforced: true, bypassOrgAuthEnabled: true } });
    await accounts.addMember(org.id, admin.id, { role: OrgMembershipRole.Admin });

    // Action
    const result = await accounts.signInService.selectOrganization(selection(admin.id, org.id));

    // Assert
    expect(result.isMfaEnabled).toBe(false);
    expect(result.audits.map((audit) => audit.event.type)).toEqual([
      EventType.ORG_ADMIN_BYPASS_SSO,
      EventType.SELECT_ORGANIZATION
    ]);
  });

  test("should stamp the root org when a Google session selects it", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id);

    // Action
    await accounts.signInService.selectOrganization(selection(user.id, org.id, { userAuthMethod: AuthMethod.GOOGLE }));

    // Assert
    expect(accounts.googleSsoLogins.rootOrgIds).toEqual([org.id]);
  });

  test("should tell a new device by mail and in the app, once", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ email: "ada@example.com" });
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id);

    // Action
    await accounts.signInService.selectOrganization(selection(user.id, org.id));
    await accounts.signInService.selectOrganization(selection(user.id, org.id));

    // Assert
    expect(accounts.userStore.row(user.id)?.devices).toEqual([{ ip: "10.0.0.1", userAgent: "Mozilla/5.0" }]);
    expect(accounts.mailer.sent.filter((mail) => mail.template === SmtpTemplates.NewDeviceJoin)).toHaveLength(1);
  });
});

describe("SignInService MFA step", () => {
  const challenge = (userId: string, overrides: TClaims = {}) =>
    crypto.jwt().sign(
      {
        authTokenType: AuthTokenType.MFA_TOKEN,
        authMethod: AuthMethod.EMAIL,
        userId,
        organizationId: "org-1",
        allowedMfaMethods: [MfaMethod.EMAIL],
        ...overrides
      },
      TEST_AUTH_SECRET,
      { expiresIn: "5m" }
    );

  test("should name the holder of a sign-in MFA token and refuse any other token", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();

    // Action
    const holder = await accounts.signInService.authenticateMfaToken(challenge(user.id));
    const other = accounts.signInService.authenticateMfaToken(
      challenge(user.id, { authTokenType: AuthTokenType.ACCESS_TOKEN })
    );

    // Assert
    expect(holder).toMatchObject({ userId: user.id, orgId: "org-1", allowedMfaMethods: [MfaMethod.EMAIL] });
    await expect(other).rejects.toThrow(new AuthenticationRefusedError({ message: "Unauthorized access" }));
  });

  test("should resend an email code only where email is allowed", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ email: "ada@example.com" });

    // Action
    const refused = await accounts.signInService
      .resendMfaToken(user.id, [MfaMethod.TOTP])
      .catch((error: unknown) => error);
    await accounts.signInService.resendMfaToken(user.id, [MfaMethod.EMAIL]);

    // Assert
    expect(refused).toEqual(
      new RuleViolationError({ message: "Email codes are not an allowed MFA method for this organization" })
    );
    expect(accounts.mailer.sent).toEqual([expect.objectContaining({ template: SmtpTemplates.EmailMfa })]);
  });

  test("should issue an MFA-verified session for a right email code", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id);
    const code = await accounts.oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_MFA, userId: user.id });

    // Action
    const { token, user: verified } = await accounts.signInService.verifyMfaToken({
      userId: user.id,
      mfaToken: code,
      mfaMethod: MfaMethod.EMAIL,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: challenge(user.id, { organizationId: org.id }),
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      orgId: org.id
    });

    // Assert
    expect(verified).toMatchObject({ id: user.id, hashedPassword: null });
    expect(claimsOf(token.access)).toMatchObject({
      organizationId: org.id,
      isMfaVerified: true,
      mfaMethod: MfaMethod.EMAIL
    });
  });

  test("should refuse a method the org does not allow", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();

    // Action
    const result = accounts.signInService.verifyMfaToken({
      userId: user.id,
      mfaToken: "123456",
      mfaMethod: MfaMethod.TOTP,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: challenge(user.id),
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0"
    });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Invalid MFA method. Use one of: email." }));
  });

  test("should answer a user with no recovery codes as a rule violation, without counting a failed attempt", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();
    const handleFailedMfaAttempt = vi.spyOn(accounts.mfaLockoutService, "handleFailedMfaAttempt");

    // Action
    const error = await accounts.signInService
      .verifyMfaToken({
        userId: user.id,
        mfaToken: "11111111",
        mfaMethod: MfaMethod.EMAIL,
        allowedMfaMethods: [MfaMethod.EMAIL],
        mfaJwtToken: "unused",
        ip: "127.0.0.1",
        userAgent: "test",
        isRecoveryCode: true
      })
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as RuleViolationError).message).toBe(
      "No recovery codes are configured for this account. Please use another MFA method."
    );
    expect(handleFailedMfaAttempt).not.toHaveBeenCalled();
  });

  test("should count a wrong recovery code as a failed attempt and refuse it as is", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();
    await accounts.mfaFactorService.activateMfa({ userId: user.id });
    const handleFailedMfaAttempt = vi.spyOn(accounts.mfaLockoutService, "handleFailedMfaAttempt");

    // Action
    const result = accounts.signInService.verifyMfaToken({
      userId: user.id,
      mfaToken: "99999999",
      mfaMethod: MfaMethod.EMAIL,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: "unused",
      ip: "127.0.0.1",
      userAgent: "test",
      isRecoveryCode: true
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(handleFailedMfaAttempt).toHaveBeenCalledWith(user.id);
  });

  test("should accept a recovery code and tell the user by mail", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ email: "ada@example.com" });
    const { recoveryCodes } = await accounts.mfaFactorService.activateMfa({ userId: user.id });

    // Action
    const { token } = await accounts.signInService.verifyMfaToken({
      userId: user.id,
      mfaToken: recoveryCodes[0],
      mfaMethod: MfaMethod.EMAIL,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: challenge(user.id),
      ip: "127.0.0.1",
      userAgent: "test",
      isRecoveryCode: true
    });

    // Assert
    expect(claimsOf(token.access)).toMatchObject({ isMfaVerified: true });
    expect(accounts.mailer.sent).toContainEqual(
      expect.objectContaining({ template: SmtpTemplates.MfaRecoveryCodeUsed, recipients: ["ada@example.com"] })
    );
  });

  test("should refuse a sign-in whose account was deleted after the first step", async () => {
    // Setup
    const accounts = arrange();

    // Action
    const result = accounts.signInService.verifyMfaToken({
      userId: "00000000-0000-4000-8000-000000000000",
      mfaToken: "11111111",
      mfaMethod: MfaMethod.EMAIL,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: "unused",
      ip: "127.0.0.1",
      userAgent: "test"
    });

    // Assert
    await expect(result).rejects.toEqual(
      new AuthenticationRefusedError({ message: "This account no longer exists. Sign in again." })
    );
  });
});

describe("SignInService.issueUserTokens", () => {
  test("should record the sign-in on the org and cap both tokens at the org's session lifetime", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id);
    accounts.organizationStore.setUserTokenExpiration(org.id, "2h");

    // Action
    const tokens = await accounts.signInService.issueUserTokens({
      userId: user.id,
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      organizationId: org.id,
      authMethod: AuthMethod.GITHUB
    });

    // Assert
    const access = claimsOf(tokens.access) as { exp: number; iat: number };
    const refresh = claimsOf(tokens.refresh) as { exp: number; iat: number };
    expect(access.exp - access.iat).toBe(2 * 60 * 60);
    expect(refresh.exp - refresh.iat).toBe(2 * 60 * 60);
    expect(accounts.orgMembership(org.id, user.id)?.lastLoginAuthMethod).toBe(AuthMethod.GITHUB);
  });

  test("should issue an unscoped session with the instance lifetimes", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();

    // Action
    const tokens = await accounts.signInService.issueUserTokens({
      userId: user.id,
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      authMethod: AuthMethod.EMAIL
    });

    // Assert
    const access = claimsOf(tokens.access) as { exp: number; iat: number; organizationId?: string };
    expect(access.organizationId).toBeUndefined();
    expect(access.exp - access.iat).toBe(24 * 60 * 60);
  });
});

describe("SignInService.issueProviderSession", () => {
  test("should hand an account that still has to verify its mailbox a signup token", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ isAccepted: false, email: "ada@example.com" });

    // Action
    const result = await accounts.signInService.issueProviderSession({
      user,
      authMethod: AuthMethod.OKTA_SAML,
      isEmailVerified: false,
      aliasId: "alias-1",
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      organizationId: "root-org",
      callbackPort: 5555,
      idpMfa: { verified: true, evidence: [], received: [] } as never
    });

    // Assert
    if (result.result !== ProviderAuthResult.SIGNUP_REQUIRED) throw new Error("expected a signup token");
    expect(result.callbackPort).toBe(5555);
    expect(result.audits).toEqual([]);
    expect(claimsOf(result.signupToken)).toMatchObject({
      authTokenType: AuthTokenType.SIGNUP_TOKEN,
      userId: user.id,
      authMethod: AuthMethod.OKTA_SAML,
      isEmailVerified: false,
      aliasId: "alias-1",
      organizationId: "root-org",
      issuingRootOrgId: "root-org",
      idpMfaOrgId: "root-org",
      email: "ada@example.com"
    });
  });

  test("should issue a session, accept a pending invitation and audit the sign-in for the org", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ email: "ada@example.com", username: "ada@example.com" });
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id, { status: OrgMembershipStatus.Invited });
    const idpMfa = { verified: false, evidence: [], received: [] } as never;

    // Action
    const result = await accounts.signInService.issueProviderSession({
      user,
      authMethod: AuthMethod.OIDC,
      isEmailVerified: true,
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      organizationId: org.id,
      idpMfa
    });

    // Assert
    if (result.result !== ProviderAuthResult.SESSION) throw new Error("expected a session");
    expect(claimsOf(result.tokens.access)).toMatchObject({ issuingRootOrgId: org.id, authMethod: AuthMethod.OIDC });
    expect(claimsOf(result.tokens.access).organizationId).toBeUndefined();
    expect(accounts.orgMembership(org.id, user.id)?.status).toBe(OrgMembershipStatus.Accepted);
    expect(result.audits).toEqual([
      expect.objectContaining({
        orgId: org.id,
        actor: {
          type: "user",
          metadata: { email: "ada@example.com", userId: user.id, username: "ada@example.com", authMethod: "oidc" }
        },
        event: { type: EventType.USER_LOGIN, metadata: { organizationId: org.id, authProvider: "oidc", idpMfa } }
      })
    ]);
  });

  test("should not bind a social session to the org it names", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();

    // Action
    const result = await accounts.signInService.issueProviderSession({
      user,
      authMethod: AuthMethod.GOOGLE,
      isEmailVerified: true,
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      organizationId: "default-org"
    });

    // Assert
    if (result.result !== ProviderAuthResult.SESSION) throw new Error("expected a session");
    expect(claimsOf(result.tokens.access).issuingRootOrgId).toBeUndefined();
  });
});
