import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { LoginMethod } from "@app/domains/platform/instance-config-core/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { buildUserAccounts } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { ProviderAuthResult } from "@app/services/auth/auth-type";

import { SocialSignInService, TSocialSignInInput } from "./service";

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

type TSettings = NonNullable<ConstructorParameters<typeof FakeInstanceConfigService>[0]>;

// Settings may name the org the arrange creates, as the GitHub default organization does.
const arrange = (settings: TSettings | ((orgId: string) => TSettings) = {}) => {
  const org = actorOrg({ name: "Corp" });
  const accessControl = buildAccessControl();
  const organizations = buildOrganizations(accessControl);
  const { organizationStore, orgPermissionService, actorContextService, ssoSessionService, orgMembershipService } =
    organizations;
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    actorContextService,
    ssoSessionService,
    organizationsService: organizations.organizationsService!,
    instanceConfigService: new FakeInstanceConfigService(typeof settings === "function" ? settings(org.id) : settings)
  });
  const socialSignInService = new SocialSignInService(
    accounts.federatedAccountService,
    orgMembershipService!,
    accounts.instanceConfigService,
    organizations.organizationsService!,
    accessControl.membershipService,
    { isCloud: false }
  );
  organizationStore.add(org);
  organizationStore.setDefaultMembershipRole(org.id, OrgMembershipRole.Member);

  const addMember = (userId: string, overrides: { status?: string; role?: string; orgId?: string } = {}) => {
    return accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId: overrides.orgId ?? org.id,
      actor: { userId },
      status: overrides.status ?? OrgMembershipStatus.Accepted,
      roles: [{ role: overrides.role ?? OrgMembershipRole.Member }]
    });
  };

  const orgMembershipOf = (userId: string) =>
    [...accessControl.grantStore.rows.memberships.values()].find(
      (row) => row.scopeOrgId === org.id && row.actorUserId === userId && row.scope === AccessScope.Organization
    );

  return { ...accounts, socialSignInService, organizationStore, org, addMember, orgMembershipOf };
};

const googleLogin = (overrides: Partial<TSocialSignInInput> = {}): TSocialSignInInput => ({
  email: "alice@mailinator.com",
  firstName: "Alice",
  authMethod: AuthMethod.GOOGLE,
  providerUserId: "google-1",
  isEmailVerifiedByProvider: true,
  ip: "127.0.0.1",
  userAgent: "test",
  ...overrides
});

describe("SocialSignInService.signIn", () => {
  test("should refuse to create an account on a disposable email domain", async () => {
    // Setup
    const accounts = arrange();

    // Action
    const error = await accounts.socialSignInService.signIn(googleLogin()).catch((caught: unknown) => caught);

    // Assert
    expect(error).toEqual(
      new RuleViolationError({
        name: "Oauth 2 login",
        message:
          "Email address 'alice@mailinator.com' is from a disposable email provider. Sign in with an account that uses a different email address."
      })
    );
    expect(accounts.userAliasStore.all()).toHaveLength(0);
  });

  test("should keep the account's email when the provider now asserts a disposable address", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ username: "alice@corp.com", email: "alice@corp.com" });
    accounts.userAliasStore.add(user.id, {
      aliasType: UserAliasType.GOOGLE,
      externalId: "google-1",
      emails: ["alice@corp.com"],
      isEmailVerified: true
    });

    // Action
    const login = await accounts.socialSignInService.signIn(googleLogin());

    // Assert
    expect(login.result).toBe(ProviderAuthResult.SESSION);
    expect(login.user.email).toBe("alice@corp.com");
    expect(accounts.userStore.row(user.id)).toMatchObject({ username: "alice@corp.com", email: "alice@corp.com" });
    expect(accounts.userAliasStore.all()[0].emails).toEqual(["alice@corp.com"]);
  });

  test("should send a code to the account's email when an unverified alias asserts a disposable address", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ username: "alice@corp.com", email: "alice@corp.com" });
    accounts.userAliasStore.add(user.id, {
      aliasType: UserAliasType.GOOGLE,
      externalId: "google-1",
      emails: ["alice@mailinator.com"],
      isEmailVerified: false
    });

    // Action
    const login = await accounts.socialSignInService.signIn(googleLogin());

    // Assert
    expect(login.result).toBe(ProviderAuthResult.SIGNUP_REQUIRED);
    expect(accounts.userAliasStore.all()[0].isEmailVerified).toBe(false);
    expect(accounts.mailer.sent.map(({ recipients }) => recipients)).toEqual([["alice@corp.com"]]);
  });

  test.each(["alice@mailinator.com", "Alice@Mailinator.com", null])(
    "should sign in an existing account on a disposable domain whose stored email is %s",
    async (storedEmail) => {
      // Setup
      const accounts = arrange();
      accounts.userStore.add({ username: "alice@mailinator.com", email: storedEmail });

      // Action
      const login = await accounts.socialSignInService.signIn(googleLogin());

      // Assert
      expect(login.result).toBe(ProviderAuthResult.SESSION);
      expect(accounts.userAliasStore.all()).toEqual([
        expect.objectContaining({ aliasType: UserAliasType.GOOGLE, isEmailVerified: true })
      ]);
      expect(accounts.mailer.sent).toHaveLength(0);
    }
  );

  test("should create a new account, complete its sign-up and issue a session when the provider verifies the address", async () => {
    // Setup
    const accounts = arrange();

    // Action
    const login = await accounts.socialSignInService.signIn(googleLogin({ email: "Bob@Corp.com" }));

    // Assert
    expect(login).toMatchObject({
      result: ProviderAuthResult.SESSION,
      didCompleteSignup: true,
      wasInvited: false,
      authMethod: AuthMethod.GOOGLE,
      orgId: "",
      user: { username: "bob@corp.com", hashedPassword: null }
    });
    expect(accounts.userAliasStore.all()).toEqual([
      expect.objectContaining({ externalId: "google-1", orgId: null, isEmailVerified: true })
    ]);
  });

  test("should send a verification code instead of a session when the provider does not verify the address", async () => {
    // Setup
    const accounts = arrange();

    // Action
    const login = await accounts.socialSignInService.signIn(
      googleLogin({ email: "bob@corp.com", isEmailVerifiedByProvider: false })
    );

    // Assert
    expect(login).toMatchObject({ result: ProviderAuthResult.SIGNUP_REQUIRED, didCompleteSignup: false });
    expect(accounts.mailer.sent.map(({ recipients }) => recipients)).toEqual([["bob@corp.com"]]);
  });

  test("should report an invited user's completed sign-up as invited", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({
      username: "bob@corp.com",
      email: "bob@corp.com",
      isAccepted: false,
      isEmailVerified: false
    });
    await accounts.addMember(user.id, { status: OrgMembershipStatus.Invited });

    // Action
    const login = await accounts.socialSignInService.signIn(googleLogin({ email: "bob@corp.com" }));

    // Assert
    expect(login).toMatchObject({ didCompleteSignup: true, wasInvited: true });
  });

  test("should refuse an unsupported auth method", async () => {
    // Setup
    const accounts = arrange();

    // Action
    const error = await accounts.socialSignInService
      .signIn(googleLogin({ authMethod: AuthMethod.OIDC }))
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(accounts.userAliasStore.all()).toHaveLength(0);
  });

  describe("login method policy", () => {
    test.each([
      [AuthMethod.GOOGLE, "Login with Google is disabled by administrator."],
      [AuthMethod.GITHUB, "Login with Github is disabled by administrator."],
      [AuthMethod.GITLAB, "Login with Gitlab is disabled by administrator."]
    ])("should refuse %s when the administrator disabled it", async (authMethod, message) => {
      // Setup
      const accounts = arrange({ settings: { enabledLoginMethods: [LoginMethod.EMAIL] } });

      // Action
      const error = await accounts.socialSignInService
        .signIn(googleLogin({ email: "bob@corp.com", authMethod }))
        .catch((caught: unknown) => caught);

      // Assert
      expect(error).toEqual(new RuleViolationError({ name: "Oauth 2 login", message }));
    });

    test.each([
      [AuthMethod.GOOGLE, LoginMethod.GOOGLE],
      [AuthMethod.GITHUB, LoginMethod.GITHUB],
      [AuthMethod.GITLAB, LoginMethod.GITLAB]
    ])("should allow %s when it is enabled", async (authMethod, loginMethod) => {
      // Setup
      const accounts = arrange({ settings: { enabledLoginMethods: [loginMethod] } });

      // Action
      const login = await accounts.socialSignInService.signIn(googleLogin({ email: "bob@corp.com", authMethod }));

      // Assert
      expect(login.result).toBe(ProviderAuthResult.SESSION);
    });

    test("should let an existing organization admin through a disabled method", async () => {
      // Setup
      const accounts = arrange({ settings: { enabledLoginMethods: [LoginMethod.EMAIL] } });
      const user = accounts.userStore.add({ username: "bob@corp.com", email: "bob@corp.com" });
      await accounts.addMember(user.id, { role: OrgMembershipRole.Admin });

      // Action
      const login = await accounts.socialSignInService.signIn(googleLogin({ email: "bob@corp.com" }));

      // Assert
      expect(login.result).toBe(ProviderAuthResult.SESSION);
    });

    test("should not let an invited organization admin through a disabled method", async () => {
      // Setup
      const accounts = arrange({ settings: { enabledLoginMethods: [LoginMethod.EMAIL] } });
      const user = accounts.userStore.add({ username: "bob@corp.com", email: "bob@corp.com" });
      await accounts.addMember(user.id, { role: OrgMembershipRole.Admin, status: OrgMembershipStatus.Invited });

      // Action
      const error = await accounts.socialSignInService
        .signIn(googleLogin({ email: "bob@corp.com" }))
        .catch((caught: unknown) => caught);

      // Assert
      expect(error).toBeInstanceOf(RuleViolationError);
    });

    test("should treat an unset allowlist as every method enabled", async () => {
      // Setup
      const accounts = arrange({ settings: { enabledLoginMethods: null } });

      // Action
      const login = await accounts.socialSignInService.signIn(googleLogin({ email: "bob@corp.com" }));

      // Assert
      expect(login.result).toBe(ProviderAuthResult.SESSION);
    });
  });

  describe("sign-up policy", () => {
    test("should refuse a new account when sign-up is closed", async () => {
      // Setup
      const accounts = arrange({ settings: { allowSignUp: false } });

      // Action
      const error = await accounts.socialSignInService
        .signIn(googleLogin({ email: "bob@corp.com" }))
        .catch((caught: unknown) => caught);

      // Assert
      expect(error).toEqual(new RuleViolationError({ name: "Oauth 2 login", message: "Sign up disabled" }));
    });

    test("should refuse a new account outside the allowed sign-up domain", async () => {
      // Setup
      const accounts = arrange({ settings: { allowedSignUpDomain: "infisical.com" } });

      // Action
      const error = await accounts.socialSignInService
        .signIn(googleLogin({ email: "bob@corp.com" }))
        .catch((caught: unknown) => caught);

      // Assert
      expect(error).toEqual(
        new RuleViolationError({ name: "Oauth 2 login", message: "Email with a domain (@corp.com) is not supported" })
      );
    });

    test("should still sign in an existing account when sign-up is closed", async () => {
      // Setup
      const accounts = arrange({ settings: { allowSignUp: false } });
      accounts.userStore.add({ username: "bob@corp.com", email: "bob@corp.com" });

      // Action
      const login = await accounts.socialSignInService.signIn(googleLogin({ email: "bob@corp.com" }));

      // Assert
      expect(login.result).toBe(ProviderAuthResult.SESSION);
    });
  });

  describe("GitHub default organization", () => {
    const withDefaultOrg = (orgId: string) => ({ settings: { defaultAuthOrgId: orgId } });

    test("should admit a new GitHub user to the default organization as accepted, naming it in the session", async () => {
      // Setup
      const accounts = arrange(withDefaultOrg);

      // Action
      const login = await accounts.socialSignInService.signIn(
        googleLogin({ email: "bob@corp.com", authMethod: AuthMethod.GITHUB })
      );

      // Assert
      expect(login).toMatchObject({ result: ProviderAuthResult.SESSION, orgId: accounts.org.id });
      expect(accounts.orgMembershipOf(login.user.id)).toMatchObject({ status: OrgMembershipStatus.Accepted });
      expect(accounts.userAliasStore.all()).toEqual([expect.objectContaining({ orgId: accounts.org.id })]);
    });

    test("should not admit a new Google user to the default organization", async () => {
      // Setup
      const accounts = arrange(withDefaultOrg);

      // Action
      const login = await accounts.socialSignInService.signIn(googleLogin({ email: "bob@corp.com" }));

      // Assert
      expect(login.orgId).toBe("");
      expect(accounts.orgMembershipOf(login.user.id)).toBeUndefined();
    });

    test("should refuse when the default organization no longer exists", async () => {
      // Setup
      const accounts = arrange({ settings: { defaultAuthOrgId: "1b0a8a8e-0000-4000-8000-000000000000" } });

      // Action
      const error = await accounts.socialSignInService
        .signIn(googleLogin({ email: "bob@corp.com", authMethod: AuthMethod.GITHUB }))
        .catch((caught: unknown) => caught);

      // Assert
      expect(error).toBeInstanceOf(RuleViolationError);
      expect(accounts.userAliasStore.all()).toHaveLength(0);
    });
  });

  describe("organization slug", () => {
    test("should name the organization in the session when the user is an active member", async () => {
      // Setup
      const accounts = arrange();
      const user = accounts.userStore.add({ username: "bob@corp.com", email: "bob@corp.com" });
      await accounts.addMember(user.id);

      // Action
      const login = await accounts.socialSignInService.signIn(
        googleLogin({ email: "bob@corp.com", orgSlug: `org-${accounts.org.id}` })
      );

      // Assert
      expect(login).toMatchObject({ orgId: accounts.org.id, orgName: "Corp" });
    });

    test("should leave the organization out when the user is not a member", async () => {
      // Setup
      const accounts = arrange();
      accounts.userStore.add({ username: "bob@corp.com", email: "bob@corp.com" });

      // Action
      const login = await accounts.socialSignInService.signIn(
        googleLogin({ email: "bob@corp.com", orgSlug: `org-${accounts.org.id}` })
      );

      // Assert
      expect(login).toMatchObject({ result: ProviderAuthResult.SESSION, orgId: "" });
      expect(login.orgName).toBeUndefined();
    });

    test("should leave the organization out, and the invitation pending, when the user is only invited", async () => {
      // Setup
      const accounts = arrange();
      const user = accounts.userStore.add({ username: "bob@corp.com", email: "bob@corp.com" });
      await accounts.addMember(user.id, { status: OrgMembershipStatus.Invited });

      // Action
      const login = await accounts.socialSignInService.signIn(
        googleLogin({ email: "bob@corp.com", orgSlug: `org-${accounts.org.id}` })
      );

      // Assert
      expect(login.orgId).toBe("");
      expect(accounts.orgMembershipOf(user.id)).toMatchObject({ status: OrgMembershipStatus.Invited });
    });

    test("should leave the organization out when the slug names a sub-organization", async () => {
      // Setup
      const accounts = arrange();
      const subOrg = actorOrg({ rootOrgId: accounts.org.id, parentOrgId: accounts.org.id });
      accounts.organizationStore.add(subOrg);
      const user = accounts.userStore.add({ username: "bob@corp.com", email: "bob@corp.com" });
      await accounts.addMember(user.id, { orgId: subOrg.id });

      // Action
      const login = await accounts.socialSignInService.signIn(
        googleLogin({ email: "bob@corp.com", orgSlug: `org-${subOrg.id}` })
      );

      // Assert
      expect(login.orgId).toBe("");
    });

    test("should leave the organization out when no organization has the slug", async () => {
      // Setup
      const accounts = arrange();
      accounts.userStore.add({ username: "bob@corp.com", email: "bob@corp.com" });

      // Action
      const login = await accounts.socialSignInService.signIn(
        googleLogin({ email: "bob@corp.com", orgSlug: "no-such-org" })
      );

      // Assert
      expect(login.orgId).toBe("");
    });
  });

  describe("a concurrent first sign-in", () => {
    test("should carry on with the alias a concurrent sign-in inserted for the same account", async () => {
      // Setup
      const accounts = arrange();
      const user = accounts.userStore.add({ username: "bob@corp.com", email: "bob@corp.com" });
      vi.spyOn(accounts.federatedAccountService, "resolveExternalAccount").mockImplementationOnce(async () => {
        accounts.userAliasStore.add(user.id, {
          aliasType: UserAliasType.GOOGLE,
          externalId: "google-1",
          emails: ["bob@corp.com"],
          isEmailVerified: true
        });
        throw new StateConflictError({ message: "alias exists" });
      });

      // Action
      const login = await accounts.socialSignInService.signIn(googleLogin({ email: "bob@corp.com" }));

      // Assert
      expect(login).toMatchObject({ result: ProviderAuthResult.SESSION, user: { id: user.id } });
    });

    test("should refuse when the concurrent sign-in's alias belongs to another account", async () => {
      // Setup
      const accounts = arrange();
      accounts.userStore.add({ username: "bob@corp.com", email: "bob@corp.com" });
      const other = accounts.userStore.add({ username: "other@corp.com", email: "other@corp.com" });
      vi.spyOn(accounts.federatedAccountService, "resolveExternalAccount").mockImplementationOnce(async () => {
        accounts.userAliasStore.add(other.id, {
          aliasType: UserAliasType.GOOGLE,
          externalId: "google-1",
          emails: ["other@corp.com"],
          isEmailVerified: true
        });
        throw new StateConflictError({ message: "alias exists" });
      });

      // Action
      const error = await accounts.socialSignInService
        .signIn(googleLogin({ email: "bob@corp.com" }))
        .catch((caught: unknown) => caught);

      // Assert
      expect(error).toEqual(
        new RuleViolationError({ name: "Oauth 2 login", message: "Unable to complete login; please retry." })
      );
    });
  });
});
