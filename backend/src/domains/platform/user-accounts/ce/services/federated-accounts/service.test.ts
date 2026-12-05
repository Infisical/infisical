import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import {
  ExternalSystemError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { ProviderAuthResult } from "@app/services/auth/auth-type";

import { UserAliasType } from "../../models/user-alias";
import { buildUserAccounts } from "../../testing/build-user-accounts";
import { signInAuditsOf } from "../sign-in/sign-in-audit";
import { TResolveExternalAccountInput } from "./service";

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

const EMAIL = "ada@corp.com";
const EXTERNAL_ID = "ada-subject";

const arrange = () => {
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
    orgMembershipService
  });
  const org = actorOrg({ name: "Corp" });
  organizationStore.add(org);
  organizationStore.setDefaultMembershipRole(org.id, OrgMembershipRole.Member);

  const addMember = (orgId: string, userId: string, overrides: { status?: string; isActive?: boolean } = {}) =>
    accessControl.seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId }, ...overrides });

  const orgMembership = (orgId: string, userId: string) =>
    [...accessControl.grantStore.rows.memberships.values()].find(
      (row) => row.scopeOrgId === orgId && row.actorUserId === userId && row.scope === AccessScope.Organization
    );

  const ssoInput = (overrides: Partial<TResolveExternalAccountInput> = {}): TResolveExternalAccountInput => ({
    ref: { aliasType: UserAliasType.OIDC, externalId: EXTERNAL_ID, orgId: org.id },
    expectedAliasId: null,
    email: EMAIL,
    firstName: "Ada",
    lastName: "Lovelace",
    mailboxTrust: false,
    newUser: { authMethods: [] },
    newAlias: { orgId: org.id },
    fillMissingName: true,
    admission: {
      orgId: org.id,
      status: OrgMembershipStatus.Invited,
      refuseInactive: true,
      seatCheck: UserAliasType.OIDC,
      inviteEmail: EMAIL
    },
    skipWritesWhenStale: true,
    ...overrides
  });

  return { ...accounts, accessControl, organizationStore, org, addMember, orgMembership, ssoInput };
};

type TArranged = ReturnType<typeof arrange>;

const aliasedUser = (
  accounts: TArranged,
  { isEmailVerified = true, user: userOverrides = {} }: { isEmailVerified?: boolean; user?: object } = {}
) => {
  const user = accounts.userStore.add({ username: EMAIL, email: EMAIL, ...userOverrides });
  const alias = accounts.userAliasStore.add(user.id, {
    aliasType: UserAliasType.OIDC,
    externalId: EXTERNAL_ID,
    orgId: accounts.org.id,
    emails: [EMAIL],
    isEmailVerified
  });
  return { user, alias };
};

describe("FederatedAccountService.findExternalAccount", () => {
  test("should find the account an alias names, not stale when the alias is verified", async () => {
    // Setup
    const accounts = arrange();
    const { user, alias } = aliasedUser(accounts);

    // Action
    const found = await accounts.federatedAccountService.findExternalAccount(
      { aliasType: UserAliasType.OIDC, externalId: EXTERNAL_ID, orgId: accounts.org.id },
      "someone-else@corp.com"
    );

    // Assert
    expect(found).toMatchObject({ user: { id: user.id }, alias: { id: alias.id }, isStale: false });
  });

  test("should report an unverified alias stale when the asserted address is none of the account's", async () => {
    // Setup
    const accounts = arrange();
    aliasedUser(accounts, { isEmailVerified: false });

    // Action
    const found = await accounts.federatedAccountService.findExternalAccount(
      { aliasType: UserAliasType.OIDC, externalId: EXTERNAL_ID, orgId: accounts.org.id },
      "attacker@corp.com"
    );

    // Assert
    expect(found.isStale).toBe(true);
  });

  test("should fall back to the account holding the asserted address when no alias exists", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ username: EMAIL, email: EMAIL });

    // Action
    const found = await accounts.federatedAccountService.findExternalAccount(
      { aliasType: UserAliasType.GOOGLE, externalId: "google-id" },
      EMAIL
    );

    // Assert
    expect(found).toMatchObject({ user: { id: user.id }, alias: null, isStale: false });
  });
});

describe("FederatedAccountService.resolveExternalAccount", () => {
  test("should create the user and alias, then admit the user to the org as invited", async () => {
    // Setup
    const accounts = arrange();

    // Action
    const resolved = await accounts.federatedAccountService.resolveExternalAccount(
      accounts.ssoInput({ mailboxTrust: true, newAlias: { orgId: accounts.org.id, username: EMAIL } })
    );

    // Assert
    expect(resolved).toMatchObject({ isNewUser: true, isStale: false, audits: [] });
    expect(resolved.user).toMatchObject({
      username: EMAIL,
      email: EMAIL,
      firstName: "Ada",
      isAccepted: true,
      isEmailVerified: true,
      authMethods: []
    });
    expect(resolved.alias).toMatchObject({
      userId: resolved.user.id,
      externalId: EXTERNAL_ID,
      aliasType: UserAliasType.OIDC,
      orgId: accounts.org.id,
      username: EMAIL,
      emails: [EMAIL],
      isEmailVerified: true
    });
    expect(accounts.orgMembership(accounts.org.id, resolved.user.id)).toMatchObject({
      status: OrgMembershipStatus.Invited,
      inviteEmail: EMAIL,
      isActive: true
    });
  });

  test("should alias the account holding the address and fill in its missing name", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ username: EMAIL, email: EMAIL, firstName: null, lastName: null });

    // Action
    const resolved = await accounts.federatedAccountService.resolveExternalAccount(accounts.ssoInput());

    // Assert
    expect(resolved).toMatchObject({ isNewUser: false, user: { id: user.id, firstName: "Ada", lastName: "Lovelace" } });
    expect(resolved.alias).toMatchObject({ userId: user.id, isEmailVerified: false });
  });

  test("should touch an unaccepted account it aliases, so the orphan sweep keeps it until the membership lands", async () => {
    // Setup
    const accounts = arrange();
    const old = new Date("2001-01-01T00:00:00Z");
    const user = accounts.userStore.add({ username: EMAIL, email: EMAIL, isAccepted: false, updatedAt: old });

    // Action
    await accounts.federatedAccountService.resolveExternalAccount(accounts.ssoInput());

    // Assert
    const saved = (await accounts.userStore.findById(user.id))!.toJSON();
    expect(new Date(saved.updatedAt).getTime()).toBeGreaterThan(old.getTime());
  });

  test("should admit an aliased account without writing to it, refusing an inactive membership", async () => {
    // Setup
    const accounts = arrange();
    const { user, alias } = aliasedUser(accounts, { user: { firstName: null } });
    await accounts.addMember(accounts.org.id, user.id, { isActive: false });

    // Action
    const error = await accounts.federatedAccountService
      .resolveExternalAccount(accounts.ssoInput({ expectedAliasId: alias.id }))
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toEqual(new PermissionDeniedError({ message: "User organization membership is inactive" }));
    expect(accounts.userStore.row(user.id)?.firstName).toBeNull();
  });

  test("should neither write to nor admit the account of a stale alias", async () => {
    // Setup
    const accounts = arrange();
    const { user, alias } = aliasedUser(accounts, { isEmailVerified: false });

    // Action
    const resolved = await accounts.federatedAccountService.resolveExternalAccount(
      accounts.ssoInput({ email: "attacker@corp.com", expectedAliasId: alias.id })
    );

    // Assert
    expect(resolved).toMatchObject({ isStale: true, user: { id: user.id } });
    expect(accounts.orgMembership(accounts.org.id, user.id)).toBeUndefined();
  });

  test("should link a trusted social provider and move the account to the address the provider now asserts", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ username: "old@corp.com", email: "old@corp.com", authMethods: [] });
    const alias = accounts.userAliasStore.add(user.id, {
      aliasType: UserAliasType.GOOGLE,
      externalId: "google-id",
      emails: ["old@corp.com"],
      isEmailVerified: true
    });

    // Action
    const resolved = await accounts.federatedAccountService.resolveExternalAccount({
      ...accounts.ssoInput({ admission: undefined, expectedAliasId: alias.id }),
      ref: { aliasType: UserAliasType.GOOGLE, externalId: "google-id" },
      providerLink: {
        authMethod: AuthMethod.GOOGLE,
        isVerifiedByProvider: true,
        linkAccount: true,
        moveToAssertedEmail: true
      }
    });

    // Assert
    expect(resolved.user).toMatchObject({
      username: EMAIL,
      email: EMAIL,
      authMethods: [AuthMethod.GOOGLE],
      firstName: "Ada",
      isGoogleVerified: true
    });
    expect(resolved.alias).toMatchObject({ emails: [EMAIL], isEmailVerified: true });
  });

  test("should refuse to move an account to an address another account holds", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ username: "old@corp.com", email: "old@corp.com" });
    accounts.userStore.add({ username: EMAIL, email: EMAIL });
    const alias = accounts.userAliasStore.add(user.id, {
      aliasType: UserAliasType.GOOGLE,
      externalId: "google-id",
      isEmailVerified: true
    });

    // Action
    const error = await accounts.federatedAccountService
      .resolveExternalAccount({
        ...accounts.ssoInput({ admission: undefined, expectedAliasId: alias.id }),
        ref: { aliasType: UserAliasType.GOOGLE, externalId: "google-id" },
        providerLink: {
          authMethod: AuthMethod.GOOGLE,
          isVerifiedByProvider: true,
          linkAccount: false,
          moveToAssertedEmail: true
        }
      })
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toEqual(
      new RuleViolationError({
        message:
          "Unable to complete login: the email associated with your SSO account is already in use by another Infisical user.",
        name: "Oauth 2 login"
      })
    );
    expect(accounts.userStore.row(user.id)?.username).toBe("old@corp.com");
  });

  test("should refuse a first sign-in when a concurrent one created the alias since it was looked up", async () => {
    // Setup
    const accounts = arrange();
    const { alias } = aliasedUser(accounts);

    // Action
    const error = await accounts.federatedAccountService
      .resolveExternalAccount(accounts.ssoInput({ expectedAliasId: null }))
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(StateConflictError);
    expect(accounts.userAliasStore.all().map(({ id }) => id)).toEqual([alias.id]);
    expect(accounts.orgMembership(accounts.org.id, alias.userId)).toBeUndefined();
  });

  test("should refuse a sign-in whose alias was replaced since it was looked up", async () => {
    // Setup
    const accounts = arrange();
    aliasedUser(accounts);

    // Action
    const error = await accounts.federatedAccountService
      .resolveExternalAccount(accounts.ssoInput({ expectedAliasId: "00000000-0000-4000-8000-000000000000" }))
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(StateConflictError);
  });

  test("should refuse a first sign-in when a concurrent one inserts the alias while this one waits for the lock", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add({ username: EMAIL, email: EMAIL });
    const lookUp = accounts.userAliasStore.findByExternalId.bind(accounts.userAliasStore);
    vi.spyOn(accounts.userAliasStore, "findByExternalId")
      .mockImplementationOnce(lookUp)
      .mockImplementationOnce(async (ref) => {
        accounts.userAliasStore.add(user.id, {
          aliasType: UserAliasType.OIDC,
          externalId: EXTERNAL_ID,
          orgId: accounts.org.id,
          emails: [EMAIL]
        });
        return lookUp(ref);
      });

    // Action
    const error = await accounts.federatedAccountService
      .resolveExternalAccount(accounts.ssoInput())
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(StateConflictError);
  });

  test("should carry the adoption's audit on an admission that fails afterwards", async () => {
    // Setup
    const accounts = arrange();
    const placeholder = accounts.userStore.add({
      username: "ada-subject@corp.com",
      email: "ada-subject@corp.com",
      isAccepted: false,
      isEmailVerified: false
    });
    await accounts.addMember(accounts.org.id, placeholder.id, { status: OrgMembershipStatus.Invited });
    accounts.organizationStore.setDefaultMembershipRole(accounts.org.id, null as unknown as string);

    // Action
    const error = await accounts.federatedAccountService
      .resolveExternalAccount(
        accounts.ssoInput({
          ref: { aliasType: UserAliasType.OIDC, externalId: "ada-subject@corp.com", orgId: accounts.org.id },
          adoptPlaceholder: { orgId: accounts.org.id, rootOrgId: accounts.org.rootOrgId },
          admission: { ...accounts.ssoInput().admission!, orgId: "missing-org" }
        })
      )
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(Error);
    expect(signInAuditsOf(error).map(({ event }) => event.type)).toEqual([
      EventType.OIDC_PROVISIONED_PLACEHOLDER_ADOPTED
    ]);
  });
});

describe("FederatedAccountService.resolveExternalAccount admitting a deactivated member", () => {
  test("should admit a new member deactivated when the admission says so", async () => {
    // Setup
    const accounts = arrange();
    const input = accounts.ssoInput();

    // Action
    const resolved = await accounts.federatedAccountService.resolveExternalAccount({
      ...input,
      admission: { ...input.admission!, refuseInactive: false, seatCheck: null, isActive: false }
    });

    // Assert
    expect(accounts.orgMembership(accounts.org.id, resolved.user.id)).toMatchObject({
      isActive: false,
      status: OrgMembershipStatus.Invited
    });
  });
});

describe("FederatedAccountService.resolveExternalAccount adopting a placeholder", () => {
  const PLACEHOLDER = "m249913@one.example.com";
  const ASSERTED = "robert@example.com";

  const arrangePlaceholder = async (overrides: object = {}) => {
    const accounts = arrange();
    const placeholder = accounts.userStore.add({
      username: PLACEHOLDER,
      email: PLACEHOLDER,
      isAccepted: false,
      isEmailVerified: false,
      ...overrides
    });
    const adopt = (externalId = PLACEHOLDER, rootOrgId = accounts.org.rootOrgId) =>
      accounts.federatedAccountService.resolveExternalAccount(
        accounts.ssoInput({
          ref: { aliasType: UserAliasType.OIDC, externalId, orgId: accounts.org.id },
          email: ASSERTED,
          adoptPlaceholder: { orgId: accounts.org.id, rootOrgId },
          admission: undefined
        })
      );
    return { accounts, placeholder, adopt };
  };

  test("should rewrite the placeholder's identity to the asserted mailbox, with an audit", async () => {
    // Setup
    const { accounts, placeholder, adopt } = await arrangePlaceholder();
    await accounts.addMember(accounts.org.id, placeholder.id, { status: OrgMembershipStatus.Invited });

    // Action
    const resolved = await adopt();

    // Assert
    expect(resolved.user).toMatchObject({ id: placeholder.id, username: ASSERTED, email: ASSERTED });
    expect(resolved.isNewUser).toBe(false);
    expect(resolved.audits).toEqual([
      expect.objectContaining({
        orgId: accounts.org.id,
        principal: null,
        event: {
          type: EventType.OIDC_PROVISIONED_PLACEHOLDER_ADOPTED,
          metadata: {
            userId: placeholder.id,
            externalId: PLACEHOLDER,
            previousUsername: PLACEHOLDER,
            newUsername: ASSERTED
          }
        }
      })
    ]);
  });

  test.each([
    ["an identifier that is not already canonical", "M249913@one.example.com"],
    ["an identifier padded with whitespace", ` ${PLACEHOLDER} `]
  ])("should decline %s, creating a new account instead", async (_name, externalId) => {
    // Setup
    const { accounts, placeholder, adopt } = await arrangePlaceholder();
    await accounts.addMember(accounts.org.id, placeholder.id);

    // Action
    const resolved = await adopt(externalId);

    // Assert
    expect(resolved).toMatchObject({ isNewUser: true, audits: [] });
    expect(accounts.userStore.row(placeholder.id)?.username).toBe(PLACEHOLDER);
  });

  test("should decline when the identifier is already the asserted email", async () => {
    // Setup
    const accounts = arrange();

    // Action
    const resolved = await accounts.federatedAccountService.resolveExternalAccount(
      accounts.ssoInput({
        ref: { aliasType: UserAliasType.OIDC, externalId: EMAIL, orgId: accounts.org.id },
        adoptPlaceholder: { orgId: accounts.org.id, rootOrgId: accounts.org.rootOrgId },
        admission: undefined
      })
    );

    // Assert
    expect(resolved).toMatchObject({ isNewUser: true, audits: [] });
  });

  test("should decline when no placeholder exists", async () => {
    // Setup
    const { adopt } = await arrangePlaceholder();

    // Action
    const resolved = await adopt("nobody@one.example.com");

    // Assert
    expect(resolved).toMatchObject({ isNewUser: true, audits: [] });
  });

  test.each([
    ["accepted", { isAccepted: true }],
    ["email verified", { isEmailVerified: true }],
    ["a ghost", { isGhost: true }],
    ["holding a password", { hashedPassword: "hash" }]
  ])("should decline a placeholder that is %s, since somebody claimed it", async (_name, overrides) => {
    // Setup
    const { accounts, placeholder, adopt } = await arrangePlaceholder(overrides);
    await accounts.addMember(accounts.org.id, placeholder.id);

    // Action
    const resolved = await adopt();

    // Assert
    expect(resolved).toMatchObject({ isNewUser: true, audits: [] });
  });

  test("should decline when any IdP has already bound the account", async () => {
    // Setup
    const { accounts, placeholder, adopt } = await arrangePlaceholder();
    await accounts.addMember(accounts.org.id, placeholder.id);
    accounts.userAliasStore.add(placeholder.id, { aliasType: UserAliasType.SAML, orgId: "another-org" });

    // Action
    const resolved = await adopt();

    // Assert
    expect(resolved).toMatchObject({ isNewUser: true, audits: [] });
  });

  test("should decline when the placeholder holds no membership in this org", async () => {
    // Setup
    const { adopt } = await arrangePlaceholder();

    // Action
    const resolved = await adopt();

    // Assert
    expect(resolved).toMatchObject({ isNewUser: true, audits: [] });
  });

  test("should decline when the placeholder also holds a membership in an unrelated org", async () => {
    // Setup
    const { accounts, placeholder, adopt } = await arrangePlaceholder();
    const unrelated = actorOrg({ name: "Unrelated" });
    accounts.organizationStore.add(unrelated);
    await accounts.addMember(accounts.org.id, placeholder.id);
    await accounts.addMember(unrelated.id, placeholder.id);

    // Action
    const resolved = await adopt();

    // Assert
    expect(resolved).toMatchObject({ isNewUser: true, audits: [] });
  });

  test("should adopt when the extra membership is a sub-org of this one, which is the same tenant", async () => {
    // Setup
    const { accounts, placeholder, adopt } = await arrangePlaceholder();
    const subOrg = actorOrg({ name: "Sub", rootOrgId: accounts.org.id, parentOrgId: accounts.org.id });
    accounts.organizationStore.add(subOrg);
    await accounts.addMember(accounts.org.id, placeholder.id);
    await accounts.addMember(subOrg.id, placeholder.id);

    // Action
    const resolved = await adopt();

    // Assert
    expect(resolved.user).toMatchObject({ id: placeholder.id, username: ASSERTED });
  });

  test("should fail the sign-in when this org's placeholder has been deactivated", async () => {
    // Setup
    const { accounts, placeholder, adopt } = await arrangePlaceholder();
    await accounts.addMember(accounts.org.id, placeholder.id, { isActive: false });

    // Action
    const error = await adopt().catch((caught: unknown) => caught);

    // Assert
    expect(error).toEqual(new PermissionDeniedError({ message: "User organization membership is inactive" }));
    expect(accounts.userStore.row(placeholder.id)?.username).toBe(PLACEHOLDER);
  });

  test("should fail the sign-in for a deactivated placeholder even when adoption would be declined anyway", async () => {
    // Setup
    const { accounts, placeholder, adopt } = await arrangePlaceholder();
    await accounts.addMember(accounts.org.id, placeholder.id, { isActive: false });
    accounts.userAliasStore.add(placeholder.id, { aliasType: UserAliasType.SAML, orgId: "another-org" });

    // Action
    const error = await adopt().catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(PermissionDeniedError);
  });

  test("should yield to the winner when a concurrent write takes the asserted email first", async () => {
    // Setup
    const { accounts, placeholder, adopt } = await arrangePlaceholder();
    await accounts.addMember(accounts.org.id, placeholder.id);
    const saveIdentity = accounts.userStore.saveIdentity.bind(accounts.userStore);
    let winnerId = "";
    vi.spyOn(accounts.userStore, "saveIdentity").mockImplementationOnce(async (user) => {
      winnerId = accounts.userStore.add({ username: ASSERTED, email: ASSERTED }).id;
      return saveIdentity(user);
    });

    // Action
    const resolved = await adopt();

    // Assert
    expect(resolved).toMatchObject({ user: { id: winnerId }, audits: [] });
    expect(accounts.userStore.row(placeholder.id)?.username).toBe(PLACEHOLDER);
  });

  test("should rethrow a conflict that no concurrent write explains", async () => {
    // Setup
    const { accounts, placeholder, adopt } = await arrangePlaceholder();
    await accounts.addMember(accounts.org.id, placeholder.id);
    const conflict = new StateConflictError({ message: "An account with this username already exists" });
    vi.spyOn(accounts.userStore, "saveIdentity").mockRejectedValueOnce(conflict);

    // Action
    const error = await adopt().catch((caught: unknown) => caught);

    // Assert
    expect(error).toBe(conflict);
  });
});

describe("FederatedAccountService.signInWithExternalAccount", () => {
  const signIn = async (
    accounts: TArranged,
    account: { user: object; alias: object },
    overrides: Partial<Parameters<TArranged["federatedAccountService"]["signInWithExternalAccount"]>[0]> = {}
  ) =>
    accounts.federatedAccountService.signInWithExternalAccount({
      account: account as never,
      email: EMAIL,
      authMethod: AuthMethod.OIDC,
      organizationId: accounts.org.id,
      markVerified: false,
      requireAcceptedAccount: true,
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      ...overrides
    });

  const recordsOf = async (accounts: TArranged, userId: string) => ({
    user: accounts.userStore.row(userId)!,
    alias: accounts.userAliasStore
      .all()
      .find((alias) => alias.userId === userId)!
      .toJSON()
  });

  test("should verify the account and alias, then issue a session", async () => {
    // Setup
    const accounts = arrange();
    const { user } = aliasedUser(accounts, {
      isEmailVerified: false,
      user: { isAccepted: false, isEmailVerified: false }
    });
    await accounts.addMember(accounts.org.id, user.id, { status: OrgMembershipStatus.Invited });

    // Action
    const session = await signIn(accounts, await recordsOf(accounts, user.id), { markVerified: true });

    // Assert
    expect(session.result).toBe(ProviderAuthResult.SESSION);
    expect(accounts.userStore.row(user.id)).toMatchObject({ isAccepted: true, isEmailVerified: true });
    expect(accounts.userAliasStore.all()[0].isEmailVerified).toBe(true);
    expect(session.audits.map(({ event }) => event.type)).toEqual([EventType.USER_LOGIN]);
    expect(accounts.mailer.sent).toHaveLength(0);
  });

  test("should not promote a stale alias, sending a verification code instead of a session", async () => {
    // Setup
    const accounts = arrange();
    const { user } = aliasedUser(accounts, {
      isEmailVerified: false,
      user: { isAccepted: false, isEmailVerified: false }
    });

    // Action
    const session = await signIn(accounts, await recordsOf(accounts, user.id), {
      markVerified: true,
      email: "attacker@corp.com"
    });

    // Assert
    expect(session.result).toBe(ProviderAuthResult.SIGNUP_REQUIRED);
    expect(accounts.userStore.row(user.id)?.isAccepted).toBe(false);
    expect(accounts.mailer.sent.map(({ template }) => template)).toEqual([SmtpTemplates.EmailVerification]);
  });

  test("should send no code for a verified alias on an unaccepted account unless the provider requires acceptance", async () => {
    // Setup
    const accounts = arrange();
    const { user } = aliasedUser(accounts, { user: { isAccepted: false } });

    // Action
    await signIn(accounts, await recordsOf(accounts, user.id), { requireAcceptedAccount: false });

    // Assert
    expect(accounts.mailer.sent).toHaveLength(0);
  });

  test("should report a failed verification mail as the provider names it", async () => {
    // Setup
    const accounts = arrange();
    const { user } = aliasedUser(accounts, { isEmailVerified: false });
    vi.spyOn(accounts.mailer, "sendMail").mockRejectedValueOnce(new Error("connection refused"));

    // Action
    const error = await signIn(accounts, await recordsOf(accounts, user.id), {
      verificationMailFailure: { name: "OidcAuthError", messagePrefix: "Error sending email. " }
    }).catch((caught: unknown) => caught);

    // Assert
    expect(error).toEqual(
      new ExternalSystemError({ name: "OidcAuthError", message: "Error sending email. connection refused" })
    );
  });

  describe("syncing the profile", () => {
    const NEW_EMAIL = "ada.l@corp.com";

    const arrangeSync = ({ aliasVerified = true }: { aliasVerified?: boolean } = {}) => {
      const accounts = arrange();
      accounts.emailDomainOwnership.own(accounts.org.id, "corp.com");
      const { user } = aliasedUser(accounts, { isEmailVerified: aliasVerified });
      const sync = async (overrides: { email?: string; firstName?: string | null; lastName?: string | null } = {}) =>
        signIn(accounts, await recordsOf(accounts, user.id), {
          email: overrides.email ?? EMAIL,
          profileSync: {
            orgId: accounts.org.id,
            firstName: "firstName" in overrides ? overrides.firstName : "Test",
            lastName: "lastName" in overrides ? overrides.lastName : user.id
          }
        });
      return { accounts, user, sync };
    };

    const auditTypes = (session: { audits: { event: { type: string } }[] }) =>
      session.audits.map(({ event }) => event.type);

    test("should do nothing when the IdP is not authoritative for the account", async () => {
      // Setup
      const accounts = arrange();
      const { user } = aliasedUser(accounts);

      // Action
      const session = await signIn(accounts, await recordsOf(accounts, user.id), { email: NEW_EMAIL });

      // Assert
      expect(accounts.userStore.row(user.id)?.username).toBe(EMAIL);
      expect(auditTypes(session)).toEqual([EventType.USER_LOGIN]);
    });

    test("should do nothing when the alias is not yet verified", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync({ aliasVerified: false });

      // Action
      await sync({ email: NEW_EMAIL, firstName: "Grace" });

      // Assert
      expect(accounts.userStore.row(user.id)).toMatchObject({ username: EMAIL, firstName: "Test" });
    });

    test("should not write when nothing differs", async () => {
      // Setup
      const { accounts, sync } = arrangeSync();
      const saveIdentity = vi.spyOn(accounts.userStore, "saveIdentity");

      // Action
      const session = await sync();

      // Assert
      expect(saveIdentity).not.toHaveBeenCalled();
      expect(auditTypes(session)).toEqual([EventType.USER_LOGIN]);
    });

    test("should carry a renamed mailbox onto the account and the alias", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync();

      // Action
      const session = await sync({ email: NEW_EMAIL });

      // Assert
      expect(accounts.userStore.row(user.id)).toMatchObject({ username: NEW_EMAIL, email: NEW_EMAIL });
      expect(accounts.userAliasStore.all()[0].emails).toEqual([EMAIL, NEW_EMAIL]);
      expect(session.audits[0]).toMatchObject({
        principal: null,
        event: {
          type: EventType.SSO_USER_PROFILE_SYNCED,
          metadata: { userId: user.id, previousEmail: EMAIL, newEmail: NEW_EMAIL }
        }
      });
    });

    test("should sync a changed name without touching the email", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync();

      // Action
      const session = await sync({ firstName: "Grace", lastName: "Hopper" });

      // Assert
      expect(accounts.userStore.row(user.id)).toMatchObject({
        username: EMAIL,
        firstName: "Grace",
        lastName: "Hopper"
      });
      expect(session.audits[0].event).toEqual({
        type: EventType.SSO_USER_PROFILE_SYNCED,
        metadata: {
          userId: user.id,
          aliasType: UserAliasType.OIDC,
          externalId: EXTERNAL_ID,
          previousFirstName: "Test",
          newFirstName: "Grace",
          previousLastName: user.id,
          newLastName: "Hopper"
        }
      });
    });

    test("should not blank out a name the assertion omits", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync();

      // Action
      await sync({ firstName: null, lastName: "  " });

      // Assert
      expect(accounts.userStore.row(user.id)).toMatchObject({ firstName: "Test", lastName: user.id });
    });

    test("should skip the email but keep the name when the address belongs to another account", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync();
      const holder = accounts.userStore.add({ username: NEW_EMAIL, email: NEW_EMAIL });

      // Action
      const session = await sync({ email: NEW_EMAIL, firstName: "Grace" });

      // Assert
      expect(accounts.userStore.row(user.id)).toMatchObject({ username: EMAIL, firstName: "Grace" });
      expect(auditTypes(session)).toEqual([
        EventType.SSO_USER_EMAIL_SYNC_SKIPPED,
        EventType.SSO_USER_PROFILE_SYNCED,
        EventType.USER_LOGIN
      ]);
      expect(session.audits[0].event.metadata).toMatchObject({ reason: "address-taken", conflictingUserId: holder.id });
    });

    test("should leave the account untouched when the conflicting account is the only change", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync();
      accounts.userStore.add({ username: NEW_EMAIL, email: NEW_EMAIL });

      // Action
      const session = await sync({ email: NEW_EMAIL });

      // Assert
      expect(accounts.userStore.row(user.id)?.username).toBe(EMAIL);
      expect(auditTypes(session)).toEqual([EventType.SSO_USER_EMAIL_SYNC_SKIPPED, EventType.USER_LOGIN]);
    });

    test("should never fail the sign-in when the address is taken between the check and the write", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync();
      vi.spyOn(accounts.userStore, "saveIdentity").mockRejectedValueOnce(
        new StateConflictError({ message: "An account with this username already exists" })
      );

      // Action
      const session = await sync({ email: NEW_EMAIL });

      // Assert
      expect(session.result).toBe(ProviderAuthResult.SESSION);
      expect(accounts.userStore.row(user.id)?.username).toBe(EMAIL);
      expect(auditTypes(session)).toEqual([EventType.SSO_USER_EMAIL_SYNC_SKIPPED, EventType.USER_LOGIN]);
    });

    test("should keep the name when the address is taken between the check and the write", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync();
      vi.spyOn(accounts.userStore, "saveIdentity").mockRejectedValueOnce(
        new StateConflictError({ message: "An account with this username already exists" })
      );

      // Action
      const session = await sync({ email: NEW_EMAIL, firstName: "Grace" });

      // Assert
      expect(accounts.userStore.row(user.id)).toMatchObject({ username: EMAIL, firstName: "Grace" });
      expect(session.audits[1].event).toMatchObject({
        type: EventType.SSO_USER_PROFILE_SYNCED,
        metadata: { newFirstName: "Grace" }
      });
      expect(session.audits[1].event.metadata).not.toHaveProperty("newEmail");
    });

    test("should never fail the sign-in on an unexpected database error", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync();
      vi.spyOn(accounts.userStore, "saveIdentity").mockRejectedValueOnce(new Error("connection reset"));

      // Action
      const session = await sync({ email: NEW_EMAIL });

      // Assert
      expect(session.result).toBe(ProviderAuthResult.SESSION);
      expect(accounts.userStore.row(user.id)?.username).toBe(EMAIL);
    });

    test("should skip the email but keep the name when the org does not own the address being replaced", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync();
      accounts.emailDomainOwnership.owned.clear();
      accounts.emailDomainOwnership.own(accounts.org.id, "new.com");

      // Action
      const session = await sync({ email: "ada@new.com", firstName: "Grace" });

      // Assert
      expect(accounts.userStore.row(user.id)).toMatchObject({ username: EMAIL, firstName: "Grace" });
      expect(session.audits[0].event.metadata).toMatchObject({ reason: "domain-not-owned" });
    });

    test("should skip the email when the org does not own the address being written", async () => {
      // Setup
      const { accounts, user, sync } = arrangeSync();

      // Action
      const session = await sync({ email: "ada@elsewhere.com" });

      // Assert
      expect(accounts.userStore.row(user.id)?.username).toBe(EMAIL);
      expect(auditTypes(session)).toEqual([EventType.SSO_USER_EMAIL_SYNC_SKIPPED, EventType.USER_LOGIN]);
    });

    test("should carry the sync's audits on a sign-in that fails afterwards", async () => {
      // Setup
      const { accounts, sync } = arrangeSync();
      vi.spyOn(accounts.signInService, "issueProviderSession").mockRejectedValueOnce(new Error("boom"));

      // Action
      const error = await sync({ email: NEW_EMAIL }).catch((caught: unknown) => caught);

      // Assert
      expect(signInAuditsOf(error).map(({ event }) => event.type)).toEqual([EventType.SSO_USER_PROFILE_SYNCED]);
    });
  });
});

describe("FederatedAccountService.queryOrgMemberAccounts", () => {
  test("should map identifiers to the users the org's or its root's SSO aliases name", async () => {
    // Setup
    const accounts = arrange();
    const [direct, viaRoot, ghost] = [
      accounts.userStore.add(),
      accounts.userStore.add(),
      accounts.userStore.add({ isGhost: true })
    ];
    accounts.userAliasStore.add(direct.id, { externalId: "upn-1", orgId: "sub-org" });
    accounts.userAliasStore.add(viaRoot.id, { externalId: "upn-2", orgId: "root-org", aliasType: UserAliasType.LDAP });
    accounts.userAliasStore.add(ghost.id, { externalId: "upn-3", orgId: "sub-org" });
    accounts.userAliasStore.add(direct.id, { externalId: "upn-4", aliasType: UserAliasType.GOOGLE });

    // Action
    const { resolved, ambiguousIdentifiers } = await accounts.federatedAccountService.queryOrgMemberAccounts({
      identifiers: ["upn-1", "upn-2", "upn-3", "upn-4", ""],
      orgId: "sub-org",
      rootOrgId: "root-org"
    });

    // Assert
    expect([...resolved.entries()].map(([identifier, user]) => [identifier, user.id])).toEqual([
      ["upn-1", direct.id],
      ["upn-2", viaRoot.id]
    ]);
    expect(ambiguousIdentifiers).toEqual([]);
  });

  test("should resolve an identifier two users' aliases share to nobody, reporting it", async () => {
    // Setup
    const accounts = arrange();
    const [first, second] = [accounts.userStore.add(), accounts.userStore.add()];
    accounts.userAliasStore.add(first.id, { externalId: "upn", orgId: "org" });
    accounts.userAliasStore.add(second.id, { externalId: "upn", orgId: "org", aliasType: UserAliasType.OIDC });

    // Action
    const result = await accounts.federatedAccountService.queryOrgMemberAccounts({
      identifiers: ["upn"],
      orgId: "org"
    });

    // Assert
    expect(result).toEqual({ resolved: new Map(), ambiguousIdentifiers: ["upn"] });
  });
});

describe("FederatedAccountService.listLinkedAccounts", () => {
  test("should list each account with its verified aliases of the type, leaving ghosts out", async () => {
    // Setup
    const accounts = arrange();
    const [linked, unlinked, ghost] = [
      accounts.userStore.add(),
      accounts.userStore.add(),
      accounts.userStore.add({ isGhost: true })
    ];
    accounts.userAliasStore.add(linked.id, {
      externalId: "101",
      aliasType: UserAliasType.GITHUB,
      isEmailVerified: true
    });
    accounts.userAliasStore.add(unlinked.id, {
      externalId: "102",
      aliasType: UserAliasType.GITHUB,
      isEmailVerified: false
    });
    accounts.userAliasStore.add(unlinked.id, { externalId: "103", orgId: "org", isEmailVerified: true });
    accounts.userAliasStore.add(ghost.id, {
      externalId: "104",
      aliasType: UserAliasType.GITHUB,
      isEmailVerified: true
    });

    // Action
    const result = await accounts.federatedAccountService.listLinkedAccounts({
      userIds: [linked.id, unlinked.id, ghost.id, linked.id],
      aliasType: UserAliasType.GITHUB
    });

    // Assert
    expect(result.map(({ user, externalIds }) => [user.id, externalIds])).toEqual([
      [linked.id, ["101"]],
      [unlinked.id, []]
    ]);
  });
});

describe("FederatedAccountService.findAlias", () => {
  test("should find the alias of that type in that org, and nothing for another org or type", async () => {
    // Setup
    const accounts = arrange();
    const user = accounts.userStore.add();
    const alias = accounts.userAliasStore.add(user.id, {
      externalId: "subject-1",
      orgId: "org-1",
      aliasType: UserAliasType.OIDC
    });

    // Action
    const [found, otherOrg, otherType] = await Promise.all([
      accounts.federatedAccountService.findAlias({
        externalId: "subject-1",
        orgId: "org-1",
        aliasType: UserAliasType.OIDC
      }),
      accounts.federatedAccountService.findAlias({
        externalId: "subject-1",
        orgId: "org-2",
        aliasType: UserAliasType.OIDC
      }),
      accounts.federatedAccountService.findAlias({
        externalId: "subject-1",
        orgId: "org-1",
        aliasType: UserAliasType.SAML
      })
    ]);

    // Assert
    expect(found?.id).toBe(alias.id);
    expect(otherOrg).toBeNull();
    expect(otherType).toBeNull();
  });
});
